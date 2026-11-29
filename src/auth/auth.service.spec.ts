import { ConflictException, InternalServerErrorException, UnauthorizedException } from '@nestjs/common';
import { AuthService } from './auth.service';

function makeChain(result: unknown) {
  const c: any = {};
  c.select = jest.fn(() => c);
  c.eq = jest.fn(() => c);
  c.maybeSingle = jest.fn().mockResolvedValue(result);
  c.insert = jest.fn(() => c);
  c.delete = jest.fn(() => c);
  c.single = jest.fn().mockResolvedValue(result);
  return c;
}

describe('AuthService', () => {
  let supabase: { getClient: jest.Mock; getAuthClient: jest.Mock };
  let auth: AuthService;
  let emailService: { sendSignupConfirmationEmail: jest.Mock };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.EMAIL_CONFIRMATION_REDIRECT_URL = 'https://nha-carro.onrender.com/confirm-email';
    supabase = { getClient: jest.fn(), getAuthClient: jest.fn() };
    emailService = { sendSignupConfirmationEmail: jest.fn().mockResolvedValue(undefined) };
    auth = new AuthService(supabase as never, emailService as never);
  });

  it('registers a passenger and sends an email confirmation without creating a session', async () => {
    const phoneLookup = makeChain({ data: null, error: null });
    const profile = makeChain({ data: { id: 'user-1', nome: 'Beto', telefone: '+2459000000', tipo_perfil: 'PASSAGEIRO' }, error: null });
    const adminClient: any = {
      auth: {
        admin: { listUsers: jest.fn().mockResolvedValue({ data: { users: [] }, error: null }), updateUserById: jest.fn().mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null }), generateLink: jest.fn().mockResolvedValue({ data: { user: { id: 'user-1' }, properties: { action_link: 'https://example.test/confirm' } }, error: null }), deleteUser: jest.fn() },
      },
      from: jest.fn().mockReturnValueOnce(phoneLookup).mockReturnValueOnce(profile),
    };
    supabase.getClient.mockReturnValue(adminClient);

    const result = await auth.register({ name: ' Beto ', email: ' Beto@Example.COM ', telefone: '+2459000000', password: 'secret123', role: 'passenger' });

    expect(result).toEqual({ message: expect.stringContaining('confirme'), email: 'beto@example.com' });
    expect(emailService.sendSignupConfirmationEmail).toHaveBeenCalledWith('beto@example.com', 'https://example.test/confirm');
    expect(supabase.getAuthClient).not.toHaveBeenCalled();
  });

  it('does not attach an app profile to an existing Auth identity', async () => {
    const generateLink = jest.fn();
    const client = {
      auth: {
        admin: {
          listUsers: jest.fn().mockResolvedValue({
            data: { users: [{ id: 'existing-user', email: 'beto@example.com' }] },
            error: null,
          }),
          generateLink,
        },
      },
    };
    supabase.getClient.mockReturnValue(client);

    await expect(auth.register({
      name: 'Beto',
      email: 'beto@example.com',
      telefone: '+2459000000',
      password: 'secret123',
      role: 'passenger',
    })).rejects.toBeInstanceOf(ConflictException);
    expect(generateLink).not.toHaveBeenCalled();
  });

  it('rejects registration when the email already exists', async () => {
    const client = {
      auth: { admin: { listUsers: jest.fn().mockResolvedValue({ data: { users: [] }, error: null }), updateUserById: jest.fn().mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null }), generateLink: jest.fn().mockResolvedValue({ data: { user: null }, error: { status: 422, message: 'User already registered' } }) } },
      from: jest.fn(() => makeChain({ data: null, error: null })),
    };
    supabase.getClient.mockReturnValue(client);

    await expect(auth.register({ name: 'Beto', email: 'beto@example.com', telefone: '+2459000000', password: 'secret123', role: 'passenger' })).rejects.toBeInstanceOf(ConflictException);
  });

  it('keeps the profile when the confirmation email delivery fails', async () => {
    const phoneLookup = makeChain({ data: null, error: null });
    const profile = makeChain({ data: { id: 'user-1', nome: 'Beto', telefone: '+2459000000', tipo_perfil: 'PASSAGEIRO' }, error: null });
    const client: any = {
      auth: {
        admin: { listUsers: jest.fn().mockResolvedValue({ data: { users: [] }, error: null }), updateUserById: jest.fn().mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null }), generateLink: jest.fn().mockResolvedValue({ data: { user: { id: 'user-1' }, properties: { action_link: 'https://example.test/confirm' } }, error: null }) },
      },
      from: jest.fn().mockReturnValueOnce(phoneLookup).mockReturnValueOnce(profile),
    };
    supabase.getClient.mockReturnValue(client);
    emailService.sendSignupConfirmationEmail.mockRejectedValue(new Error('Resend unavailable'));

    await expect(auth.register({ name: 'Beto', email: 'beto@example.com', telefone: '+2459000000', password: 'secret123', role: 'passenger' }))
      .rejects.toBeInstanceOf(InternalServerErrorException);
    expect(profile.delete).not.toHaveBeenCalled();
  });

  it('resends confirmation through Supabase Auth without revealing account existence', async () => {
    const resend = jest.fn().mockResolvedValue({ error: null });
    supabase.getAuthClient.mockReturnValue({ auth: { resend } });

    const result = await auth.resendSignupConfirmation(' Beto@Example.COM ');

    expect(resend).toHaveBeenCalledWith({
      type: 'signup',
      email: 'beto@example.com',
      options: { emailRedirectTo: 'https://nha-carro.onrender.com/confirm-email' },
    });
    expect(result.message).toContain('Se existir uma conta pendente');
  });

  it('repairs a missing profile only after the email is confirmed', async () => {
    const profile = {
      id: 'user-recovered',
      nome: 'Beto',
      telefone: '+2459000000',
      tipo_perfil: 'PASSAGEIRO',
      status_conta: 'ATIVO',
    };
    const missingProfile = makeChain({ data: null, error: null });
    const recoveredProfile = makeChain({ data: profile, error: null });
    const insertProfile = makeChain({ data: { id: 'user-recovered' }, error: null });
    const authClient: any = {
      auth: {
        signInWithPassword: jest.fn().mockResolvedValue({
          data: {
            user: {
              id: 'user-recovered',
              email: 'beto@example.com',
              email_confirmed_at: '2026-11-20T10:00:00Z',
              app_metadata: {
                registration: {
                  full_name: 'Beto',
                  phone: '+2459000000',
                  role: 'passenger',
                },
              },
            },
            session: { access_token: 'access-token', refresh_token: 'refresh-token' },
          },
          error: null,
        }),
      },
      from: jest.fn()
        .mockReturnValueOnce(missingProfile)
        .mockReturnValueOnce(recoveredProfile),
    };
    const adminClient: any = {
      from: jest.fn(() => insertProfile),
    };
    supabase.getAuthClient.mockReturnValue(authClient);
    supabase.getClient.mockReturnValue(adminClient);

    const result = await auth.login({ email: 'beto@example.com', password: 'secret123' });

    expect(adminClient.from).toHaveBeenCalledWith('usuarios');
    expect(insertProfile.insert).toHaveBeenCalledWith({
      id: 'user-recovered',
      nome: 'Beto',
      telefone: '+2459000000',
      tipo_perfil: 'PASSAGEIRO',
    });
    expect(result).toMatchObject({ id: 'user-recovered', role: 'passenger' });
  });

  it('retries creation of a missing driver vehicle after confirmed login', async () => {
    const profile = makeChain({
      data: {
        id: 'driver-1',
        nome: 'Motorista',
        telefone: '+2459000001',
        tipo_perfil: 'MOTORISTA',
        status_conta: 'ATIVO',
      },
      error: null,
    });
    const missingVehicle = makeChain({ data: null, error: null });
    const insertedVehicle = makeChain({ data: { motorista_id: 'driver-1' }, error: null });
    const authClient: any = {
      auth: {
        signInWithPassword: jest.fn().mockResolvedValue({
          data: {
            user: {
              id: 'driver-1',
              email: 'driver@example.com',
              email_confirmed_at: '2026-11-20T10:00:00Z',
              app_metadata: {
                registration: {
                  role: 'driver',
                  vehicle: 'Toyota Corolla',
                  plate: 'AA-00-BB',
                },
              },
            },
            session: { access_token: 'access-token', refresh_token: 'refresh-token' },
          },
          error: null,
        }),
      },
      from: jest.fn().mockReturnValueOnce(phoneLookup).mockReturnValueOnce(profile),
    };
    const adminClient: any = {
      from: jest.fn()
        .mockReturnValueOnce(missingVehicle)
        .mockReturnValueOnce(insertedVehicle),
    };
    supabase.getAuthClient.mockReturnValue(authClient);
    supabase.getClient.mockReturnValue(adminClient);

    const result = await auth.login({ email: 'driver@example.com', password: 'secret123' });

    expect(insertedVehicle.insert).toHaveBeenCalledWith({
      motorista_id: 'driver-1',
      placa: 'AA-00-BB',
      marca_modelo: 'Toyota Corolla',
      cor: 'Não informada',
      categoria: 'TAXI_TRADICIONAL',
    });
    expect(result).toMatchObject({ id: 'driver-1', role: 'driver' });
  });

  it('rejects invalid login credentials', async () => {
    const client = { auth: { signInWithPassword: jest.fn().mockResolvedValue({ data: { user: null, session: null }, error: { message: 'Invalid login credentials' } }) } };
    supabase.getAuthClient.mockReturnValue(client);

    await expect(auth.login({ email: 'beto@example.com', password: 'wrongpass' })).rejects.toBeInstanceOf(UnauthorizedException);
  });

  it('returns a clear message when the email has not been confirmed', async () => {
    const client = {
      auth: {
        signInWithPassword: jest.fn().mockResolvedValue({
          data: { user: null, session: null },
          error: { message: 'Email not confirmed' },
        }),
      },
    };
    supabase.getAuthClient.mockReturnValue(client);

    await expect(
      auth.login({ email: 'beto@example.com', password: 'secret123' }),
    ).rejects.toThrow('Confirme o seu e-mail antes de iniciar sessão.');
  });

  it('rejects a blocked account after authentication', async () => {
    const profile = makeChain({ data: { id: 'user-1', nome: 'Beto', telefone: '+2459000000', tipo_perfil: 'PASSAGEIRO', status_conta: 'BLOQUEADO' }, error: null });
    const signOut = jest.fn().mockResolvedValue({ error: null });
    const authClient: any = {
      auth: {
        signInWithPassword: jest.fn().mockResolvedValue({ data: { user: { id: 'user-1', email: 'beto@example.com' }, session: { access_token: 'access-token', refresh_token: 'refresh-token' } }, error: null }),
      },
      from: jest.fn(() => profile),
    };
    supabase.getAuthClient.mockReturnValue(authClient);
    supabase.getClient.mockReturnValue({ auth: { admin: { signOut } } });

    await expect(auth.login({ email: 'beto@example.com', password: 'secret123' })).rejects.toBeInstanceOf(UnauthorizedException);
    expect(signOut).toHaveBeenCalledWith('access-token');
  });

  it('does not delete an Auth identity when profile creation fails', async () => {
    const phoneLookup = makeChain({ data: null, error: null });
    const profile = makeChain({ data: null, error: { code: '23505', message: 'duplicate phone' } });
    const deleteUser = jest.fn().mockResolvedValue({ error: null });
    const client: any = {
      auth: { admin: { listUsers: jest.fn().mockResolvedValue({ data: { users: [] }, error: null }), updateUserById: jest.fn().mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null }), generateLink: jest.fn().mockResolvedValue({ data: { user: { id: 'user-1' }, properties: { action_link: 'https://example.test/confirm' } }, error: null }), deleteUser } },
      from: jest.fn(() => profile),
    };
    supabase.getClient.mockReturnValue(client);

    await expect(auth.register({ name: 'Beto', email: 'beto@example.com', telefone: '+2459000000', password: 'secret123', role: 'passenger' })).rejects.toBeInstanceOf(ConflictException);
    expect(deleteUser).not.toHaveBeenCalled();
  });

  it('maps unexpected registration failure to a server error', async () => {
    const client = {
      auth: { admin: { listUsers: jest.fn().mockResolvedValue({ data: { users: [] }, error: null }), updateUserById: jest.fn().mockResolvedValue({ data: { user: { id: 'user-1' } }, error: null }), generateLink: jest.fn().mockResolvedValue({ data: { user: null }, error: { status: 500, message: 'Auth unavailable' } }) } },
      from: jest.fn(() => makeChain({ data: null, error: null })),
    };
    supabase.getClient.mockReturnValue(client);

    await expect(auth.register({ name: 'Beto', email: 'beto@example.com', telefone: '+2459000000', password: 'secret123', role: 'passenger' })).rejects.toBeInstanceOf(InternalServerErrorException);
  });
});
