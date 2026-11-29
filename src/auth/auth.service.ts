import {
  ConflictException,
  Injectable,
  InternalServerErrorException,
  UnauthorizedException,
} from '@nestjs/common';
import { SupabaseService } from '../supabase/supabase.service';
import { EmailService } from './email.service';
import { LoginDto } from './dto/login.dto';
import { RegisterDto, RegistrationRole } from './dto/register.dto';

export type PublicUser = {
  id: string;
  name: string;
  email: string;
  role: 'passenger' | 'driver' | 'admin';
};

export type AuthResponse = PublicUser & {
  access_token: string;
  refresh_token: string;
};

const ROLE_TO_DATABASE: Record<RegistrationRole, 'PASSAGEIRO' | 'MOTORISTA'> = {
  passenger: 'PASSAGEIRO',
  driver: 'MOTORISTA',
};

const DATABASE_TO_ROLE: Record<
  'PASSAGEIRO' | 'MOTORISTA' | 'ADMIN',
  PublicUser['role']
> = {
  PASSAGEIRO: 'passenger',
  MOTORISTA: 'driver',
  ADMIN: 'admin',
};

@Injectable()
export class AuthService {
  constructor(
    private readonly supabase: SupabaseService,
    private readonly emailService: EmailService,
  ) {}

  async register(dto: RegisterDto): Promise<{ message: string; email: string }> {
    const email = dto.email.trim().toLowerCase();
    const name = dto.name.trim();
    const redirectTo = process.env.EMAIL_CONFIRMATION_REDIRECT_URL;
    if (!redirectTo) {
      throw new InternalServerErrorException(
        'A confirmação de e-mail ainda não está configurada.',
      );
    }

    const client = this.supabase.getClient();

    // Fail closed if this email already has an Auth identity. generateLink is
    // an admin operation and must not be used to attach a new app profile to an
    // identity that may belong to someone else or to a previous partial signup.
    const perPage = 1000;
    for (let page = 1; ; page += 1) {
      const listed = await client.auth.admin.listUsers({ page, perPage });
      if (listed.error) {
        throw new InternalServerErrorException(
          'Não foi possível validar o endereço de e-mail para o registo.',
        );
      }
      const existing = listed.data.users.some(
        (user) => user.email?.trim().toLowerCase() === email,
      );
      if (existing) {
        throw new ConflictException(
          'Este e-mail já está associado a uma conta. Se ainda não confirmou o endereço, solicite o reenvio da confirmação.',
        );
      }
      if (listed.data.users.length < perPage) break;
    }

    const existingPhone = await client
      .from('usuarios')
      .select('id')
      .eq('telefone', dto.telefone.trim())
      .maybeSingle();
    if (existingPhone.error) {
      throw new InternalServerErrorException(
        'Não foi possível validar o telefone para o registo.',
      );
    }
    if (existingPhone.data) {
      throw new ConflictException('Este telefone já está associado a outra conta.');
    }

    const generated = await client.auth.admin.generateLink({
      type: 'signup',
      email,
      password: dto.password,
      options: {
        redirectTo,
        data: { full_name: name },
      },
    });

    if (generated.error || !generated.data.user || !generated.data.properties?.action_link) {
      if (
        generated.error?.status === 422 ||
        generated.error?.code === 'email_exists' ||
        generated.error?.message?.toLowerCase().includes('already registered')
      ) {
        throw new ConflictException('Este e-mail já está registrado. Se ainda não confirmou o endereço, solicite o reenvio da confirmação.');
      }
      throw new InternalServerErrorException(
        generated.error?.message ?? 'Não foi possível preparar a confirmação da conta.',
      );
    }

    const authUser = generated.data.user;
    const registrationMetadata = await client.auth.admin.updateUserById(
      authUser.id,
      {
        app_metadata: {
          ...(authUser.app_metadata ?? {}),
          registration: {
            full_name: name,
            phone: dto.telefone.trim(),
            role: dto.role,
            vehicle: dto.vehicle?.trim() ?? '',
            plate: dto.plate?.trim() ?? '',
          },
        },
      },
    );

    if (registrationMetadata.error) {
      throw new InternalServerErrorException(
        'Não foi possível preparar a recuperação segura do registo. Solicite novamente a confirmação antes de tentar iniciar sessão.',
      );
    }

    const profile = await client
      .from('usuarios')
      .insert({
        id: authUser.id,
        nome: name,
        telefone: dto.telefone.trim(),
        tipo_perfil: ROLE_TO_DATABASE[dto.role],
      })
      .select('id, nome, telefone, tipo_perfil')
      .single();

    if (profile.error || !profile.data) {
      // Do not delete the Auth identity here: generateLink may return an existing
      // unconfirmed user. A failed profile insert must never remove that account.
      if (profile.error?.code === '23505') {
        throw new ConflictException('Este e-mail ou telefone já está registrado.');
      }
      throw new InternalServerErrorException(
        profile.error?.message ?? 'Não foi possível criar o perfil.',
      );
    }

    // Vehicle creation is completed after the owner confirms the email and signs in.
    // The registration details are kept in trusted Auth app_metadata so transient profile
    // or vehicle write failures can be recovered without deleting an Auth identity.

    // Keep the profile if email delivery fails. This allows the user to request
    // another confirmation without creating a second profile or Auth identity.
    try {
      await this.emailService.sendSignupConfirmationEmail(
        email,
        generated.data.properties.action_link,
      );
    } catch {
      throw new InternalServerErrorException(
        'A conta foi criada, mas não conseguimos enviar o e-mail. Use a opção de reenviar confirmação.',
      );
    }

    return {
      message: 'Conta criada. Verifique o seu e-mail e confirme o endereço antes de iniciar sessão.',
      email,
    };
  }

  async resendSignupConfirmation(emailInput: string): Promise<{ message: string }> {
    const email = emailInput.trim().toLowerCase();
    const redirectTo = process.env.EMAIL_CONFIRMATION_REDIRECT_URL;
    const genericMessage =
      'Se existir uma conta pendente para esse endereço, enviaremos instruções de confirmação.';

    if (!redirectTo) return { message: genericMessage };

    try {
      // Supabase Auth's resend endpoint sends through the project's configured
      // Auth SMTP provider. Configure that provider (e.g. Resend SMTP) before
      // relying on this recovery path in production.
      await this.supabase.getAuthClient().auth.resend({
        type: 'signup',
        email,
        options: { emailRedirectTo: redirectTo },
      });
    } catch {
      // Do not disclose account existence or provider errors to callers.
    }

    return { message: genericMessage };
  }

  async login(dto: LoginDto): Promise<AuthResponse> {
    const authClient = this.supabase.getAuthClient();
    const email = dto.email.trim().toLowerCase();

    const signedIn = await authClient.auth.signInWithPassword({
      email,
      password: dto.password,
    });

    if (signedIn.error || !signedIn.data.user || !signedIn.data.session) {
      if (signedIn.error?.message?.toLowerCase().includes('email not confirmed')) {
        throw new UnauthorizedException('Confirme o seu e-mail antes de iniciar sessão.');
      }
      throw new UnauthorizedException('Credenciais inválidas.');
    }

    const adminClient = this.supabase.getClient();
    let profile = await authClient
      .from('usuarios')
      .select('id, nome, telefone, tipo_perfil, status_conta')
      .eq('id', signedIn.data.user.id)
      .maybeSingle();

    if (!profile.error && !profile.data && signedIn.data.user.email_confirmed_at) {
      await this.recoverConfirmedRegistration(adminClient, signedIn.data.user);
      profile = await authClient
        .from('usuarios')
        .select('id, nome, telefone, tipo_perfil, status_conta')
        .eq('id', signedIn.data.user.id)
        .maybeSingle();
    }

    if (profile.error || !profile.data) {
      throw new UnauthorizedException('Perfil de usuário não encontrado. Se acabou de confirmar o e-mail, solicite novamente a confirmação ou contacte o suporte.');
    }

    if (profile.data.status_conta === 'BLOQUEADO') {
      await this.supabase
        .getClient()
        .auth.admin.signOut(signedIn.data.session.access_token);
      throw new UnauthorizedException('Esta conta está bloqueada.');
    }

    await this.ensureRegistrationVehicle(
      adminClient,
      signedIn.data.user,
      profile.data.tipo_perfil,
    );

    return this.toAuthResponse(
      profile.data,
      signedIn.data.user.email ?? email,
      signedIn.data.session,
    );
  }

  async refresh(rawRefreshToken: string): Promise<AuthResponse> {
    const authClient = this.supabase.getAuthClient();
    const refreshed = await authClient.auth.refreshSession({
      refresh_token: rawRefreshToken,
    });

    if (refreshed.error || !refreshed.data.user || !refreshed.data.session) {
      throw new UnauthorizedException('Refresh token inválido, expirado ou revogado.');
    }

    const profile = await authClient
      .from('usuarios')
      .select('id, nome, telefone, tipo_perfil, status_conta')
      .eq('id', refreshed.data.user.id)
      .maybeSingle();

    if (profile.error || !profile.data || profile.data.status_conta === 'BLOQUEADO') {
      throw new UnauthorizedException('Sessão inválida.');
    }

    return this.toAuthResponse(
      profile.data,
      refreshed.data.user.email ?? '',
      refreshed.data.session,
    );
  }

  async logout(rawRefreshToken: string): Promise<void> {
    const authClient = this.supabase.getAuthClient();
    const refreshed = await authClient.auth.refreshSession({
      refresh_token: rawRefreshToken,
    });

    if (refreshed.error || !refreshed.data.user || !refreshed.data.session) {
      return;
    }

    const signedOut = await authClient.auth.signOut({ scope: 'local' });

    if (signedOut.error) {
      throw new InternalServerErrorException(
        signedOut.error.message ?? 'Não foi possível encerrar a sessão.',
      );
    }
  }

  async getUserFromToken(payload: { sub: string; email: string; role: PublicUser['role'] }) {
    const client = this.supabase.getClient();
    const result = await client
      .from('usuarios')
      .select('id, nome, telefone, tipo_perfil, status_conta')
      .eq('id', payload.sub)
      .maybeSingle();

    if (result.error || !result.data || result.data.status_conta === 'BLOQUEADO') {
      throw new UnauthorizedException('Sessão inválida.');
    }

    return this.toPublicUser(result.data, payload.email);
  }

  private async recoverConfirmedRegistration(
    client: ReturnType<SupabaseService['getClient']>,
    user: {
      id: string;
      email_confirmed_at?: string | null;
      app_metadata?: Record<string, unknown>;
    },
  ): Promise<void> {
    const registration = user.app_metadata?.registration;
    const payload =
      registration && typeof registration === 'object'
        ? (registration as Record<string, unknown>)
        : {};
    const name =
      typeof payload.full_name === 'string' ? payload.full_name.trim() : '';
    const phone = typeof payload.phone === 'string' ? payload.phone.trim() : '';
    const role = payload.role;

    // Authorization-relevant registration data comes only from app_metadata,
    // which clients cannot edit. A user_metadata role is never trusted here.
    if (
      !user.email_confirmed_at ||
      !name ||
      !phone ||
      (role !== 'passenger' && role !== 'driver')
    ) {
      throw new UnauthorizedException(
        'O registo desta conta está incompleto. Contacte o suporte para concluir a ativação.',
      );
    }

    const inserted = await client
      .from('usuarios')
      .insert({
        id: user.id,
        nome: name,
        telefone: phone,
        tipo_perfil: ROLE_TO_DATABASE[role],
      })
      .select('id')
      .single();

    if (inserted.error) {
      // A concurrent login may have completed the same insert. Confirm by id
      // before treating a unique-constraint response as a real conflict.
      const existing = await client
        .from('usuarios')
        .select('id')
        .eq('id', user.id)
        .maybeSingle();
      if (existing.error || !existing.data) {
        if (inserted.error.code === '23505') {
          throw new ConflictException(
            'O telefone informado já está associado a outra conta. Contacte o suporte para corrigir o registo.',
          );
        }
        throw new InternalServerErrorException(
          'Não foi possível recuperar o perfil desta conta.',
        );
      }
    }
  }

  private async ensureRegistrationVehicle(
    client: ReturnType<SupabaseService['getClient']>,
    user: {
      id: string;
      app_metadata?: Record<string, unknown>;
    },
    profileRole: 'PASSAGEIRO' | 'MOTORISTA' | 'ADMIN',
  ): Promise<void> {
    if (profileRole !== 'MOTORISTA') return;

    const registration = user.app_metadata?.registration;
    const payload =
      registration && typeof registration === 'object'
        ? (registration as Record<string, unknown>)
        : {};
    if (
      payload.role !== 'driver' ||
      typeof payload.vehicle !== 'string' ||
      !payload.vehicle.trim() ||
      typeof payload.plate !== 'string' ||
      !payload.plate.trim()
    ) {
      return;
    }

    const existing = await client
      .from('veiculos_motoristas')
      .select('motorista_id')
      .eq('motorista_id', user.id)
      .maybeSingle();

    if (existing.error) {
      throw new InternalServerErrorException(
        'Não foi possível validar o veículo desta conta.',
      );
    }
    if (existing.data) return;

    const inserted = await client
      .from('veiculos_motoristas')
      .insert({
        motorista_id: user.id,
        placa: payload.plate.trim(),
        marca_modelo: payload.vehicle.trim(),
        cor: 'Não informada',
        categoria: 'TAXI_TRADICIONAL',
      })
      .select('motorista_id')
      .single();

    if (inserted.error) {
      const afterInsert = await client
        .from('veiculos_motoristas')
        .select('motorista_id')
        .eq('motorista_id', user.id)
        .maybeSingle();
      if (afterInsert.error || !afterInsert.data) {
        if (inserted.error.code === '23505') {
          throw new ConflictException(
            'A matrícula informada já está associada a outro veículo. Contacte o suporte.',
          );
        }
        throw new InternalServerErrorException(
          'Não foi possível concluir o cadastro do veículo. Tente novamente.',
        );
      }
    }
  }

  private toAuthResponse(
    user: {
      id: string;
      nome: string;
      telefone: string;
      tipo_perfil: 'PASSAGEIRO' | 'MOTORISTA' | 'ADMIN';
    },
    email: string,
    session: { access_token: string; refresh_token: string },
  ): AuthResponse {
    return {
      ...this.toPublicUser(user, email),
      access_token: session.access_token,
      refresh_token: session.refresh_token,
    };
  }

  private toPublicUser(
    user: {
      id: string;
      nome: string;
      telefone: string;
      tipo_perfil: 'PASSAGEIRO' | 'MOTORISTA' | 'ADMIN';
    },
    email: string,
  ): PublicUser {
    return {
      id: user.id,
      name: user.nome,
      email,
      role: DATABASE_TO_ROLE[user.tipo_perfil],
    };
  }
}
