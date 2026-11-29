import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { RidesService } from './rides.service';

function queryChain(result: unknown) {
  const c: any = {};
  c.select = jest.fn(() => c);
  c.eq = jest.fn(() => c);
  c.is = jest.fn(() => c);
  c.in = jest.fn(() => c);
  c.limit = jest.fn(() => c);
  c.order = jest.fn().mockResolvedValue(result);
  c.maybeSingle = jest.fn().mockResolvedValue(result);
  c.single = jest.fn().mockResolvedValue(result);
  c.insert = jest.fn(() => c);
  c.update = jest.fn(() => c);
  return c;
}

const passenger = { sub: 'passenger-1', email: 'p@example.com', role: 'passenger' as const };
const driver = { sub: 'driver-1', email: 'd@example.com', role: 'driver' as const };
const token = 'access-token';

describe('RidesService', () => {
  let supabase: { getUserClient: jest.Mock; getClient: jest.Mock };
  let wallet: { completeRideSettlement: jest.Mock };
  let service: RidesService;

  beforeEach(() => {
    jest.clearAllMocks();
    supabase = { getUserClient: jest.fn(), getClient: jest.fn() };
    wallet = { completeRideSettlement: jest.fn() };
    service = new RidesService(supabase as never, wallet as never);
  });

  it('rejects admin operational summary for non-admin users', async () => {
    await expect(service.adminSummary(passenger)).rejects.toBeInstanceOf(ForbiddenException);
    expect(supabase.getClient).not.toHaveBeenCalled();
  });

  it('aggregates real ride and user records for the admin summary', async () => {
    const rideRows = [
      { status: 'CONCLUIDA', valor_total: 2500, valor_comissao: 500, criado_em: '2026-11-09T09:00:00Z' },
      { status: 'CONCLUIDA', valor_total: 3500, valor_comissao: 700, criado_em: '2026-11-08T09:00:00Z' },
      { status: 'CANCELADA', valor_total: 0, valor_comissao: 0, criado_em: '2026-11-07T09:00:00Z' },
    ];
    const client: any = {
      from: jest.fn((table: string) => {
        const query: any = {};
        query.select = jest.fn(() => query);
        query.order = jest.fn(() => query);
        query.range = jest.fn(async () => ({
          data: table === 'corridas'
            ? (query._rangeFrom === 0 ? rideRows : [])
            : (query._rangeFrom === 0 ? [{ id: 'u1', avaliacao_media: 4.5 }] : []),
          error: null,
        }));
        query.eq = jest.fn(() => query);
        query.range = jest.fn((from: number) => {
          query._rangeFrom = from;
          return Promise.resolve({
            data: table === 'corridas'
              ? (from === 0 ? rideRows : [])
              : (from === 0 ? [{ id: 'u1', avaliacao_media: 4.5 }] : []),
            error: null,
          });
        });
        return query;
      }),
    };
    supabase.getClient.mockReturnValue(client);
    const admin = { sub: 'admin-1', email: 'a@example.com', role: 'admin' as const };

    const result = await service.adminSummary(admin);

    expect(result.rides).toMatchObject({ total: 3, completed: 2, cancelled: 1, active: 0 });
    expect(result.financial).toMatchObject({
      grossCompleted: 6000,
      commissionsAccrued: 1200,
      averageCompletedFare: 3000,
      currency: 'CFA',
    });
    expect(result.users).toMatchObject({
      drivers: 1,
      passengers: 1,
      driversRated: 1,
      averageDriverRating: 4.5,
    });
  });

  it('paginates all ride records when the admin summary exceeds 1,000 rows', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-10T12:00:00.000Z'));
    try {
      const rideRows = Array.from({ length: 1001 }, (_, index) => ({
        status: 'CONCLUIDA',
        valor_total: 2500,
        valor_comissao: 500,
        criado_em: '2026-11-10T12:00:00.000Z',
      }));
      const requestedRanges: Array<[number, number]> = [];
      const client: any = {
        from: jest.fn((table: string) => {
          const query: any = {};
          query.select = jest.fn(() => query);
          query.order = jest.fn(() => query);
          query.eq = jest.fn(() => query);
          query.range = jest.fn(async (from: number, to: number) => {
            if (table === 'corridas') requestedRanges.push([from, to]);
            const rows = table === 'corridas' ? rideRows : [];
            return { data: rows.slice(from, to + 1), error: null };
          });
          return query;
        }),
      };
      supabase.getClient.mockReturnValue(client);
      const admin = { sub: 'admin-1', email: 'a@example.com', role: 'admin' as const };

      const result = await service.adminSummary(admin);

      expect(requestedRanges).toEqual([[0, 999], [1000, 1999]]);
      expect(result.rides).toMatchObject({ total: 1001, completed: 1001 });
      expect(result.weeklyActivity.find((day) => day.date === '2026-11-10')).toMatchObject({
        total: 1001,
        completed: 1001,
        cancelled: 0,
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('builds exactly seven UTC activity days and excludes records outside the date window', async () => {
    jest.useFakeTimers();
    jest.setSystemTime(new Date('2026-11-12T10:30:00.000Z'));
    try {
      const rideRows = [
        { status: 'CONCLUIDA', valor_total: 2500, valor_comissao: 500, criado_em: '2026-11-05T23:59:59.999Z' },
        { status: 'CONCLUIDA', valor_total: 2500, valor_comissao: 500, criado_em: '2026-11-06T00:00:00.000Z' },
        { status: 'CANCELADA', valor_total: 0, valor_comissao: 0, criado_em: '2026-11-12T23:59:59.999Z' },
        { status: 'CONCLUIDA', valor_total: 2500, valor_comissao: 500, criado_em: '2026-11-13T00:00:00.000Z' },
      ];
      const client: any = {
        from: jest.fn((table: string) => {
          const query: any = {};
          query.select = jest.fn(() => query);
          query.order = jest.fn(() => query);
          query.eq = jest.fn(() => query);
          query.range = jest.fn(async (from: number, to: number) => ({
            data: table === 'corridas' ? rideRows.slice(from, to + 1) : [],
            error: null,
          }));
          return query;
        }),
      };
      supabase.getClient.mockReturnValue(client);
      const admin = { sub: 'admin-1', email: 'a@example.com', role: 'admin' as const };

      const result = await service.adminSummary(admin);

      expect(result.weeklyActivity).toHaveLength(7);
      expect(result.weeklyActivity.map((day) => day.date)).toEqual([
        '2026-11-06',
        '2026-11-07',
        '2026-11-08',
        '2026-11-09',
        '2026-11-10',
        '2026-11-11',
        '2026-11-12',
      ]);
      expect(result.weeklyActivity[0]).toMatchObject({ total: 1, completed: 1, cancelled: 0 });
      expect(result.weeklyActivity[6]).toMatchObject({ total: 1, completed: 0, cancelled: 1 });
      expect(result.weeklyActivity.reduce((sum, day) => sum + day.total, 0)).toBe(2);
    } finally {
      jest.useRealTimers();
    }
  });

  it('rejects admin ride history for non-admin users', async () => {
    await expect(service.adminHistory(passenger)).rejects.toBeInstanceOf(ForbiddenException);
    expect(supabase.getClient).not.toHaveBeenCalled();
  });

  it('returns recent ride history to admins with passenger and driver details', async () => {
    const query: any = {};
    query.select = jest.fn(() => query);
    query.order = jest.fn(() => query);
    query.limit = jest.fn().mockResolvedValue({
      data: [{
        id: 'ride-1',
        passageiro_id: 'passenger-1',
        motorista_id: 'driver-1',
        valor_total: 2500,
        valor_comissao: 500,
        forma_pagamento: 'DINHEIRO',
        status: 'CONCLUIDA',
        criado_em: '2026-11-09T00:45:50Z',
        passageiro: { nome: 'Passageiro Teste', telefone: '000' },
        motorista: { nome: 'Motorista Teste', telefone: '111' },
      }],
      error: null,
    });
    supabase.getClient.mockReturnValue({
      from: jest.fn().mockReturnValue(query),
    });
    const admin = { sub: 'admin-1', email: 'a@example.com', role: 'admin' as const };

    const result = await service.adminHistory(admin);

    expect(supabase.getClient).toHaveBeenCalledTimes(1);
    expect(query.order).toHaveBeenCalledWith('criado_em', { ascending: false });
    expect(query.limit).toHaveBeenCalledWith(100);
    expect(result.rides[0]).toMatchObject({
      rideId: 'ride-1',
      status: 'CONCLUIDA',
      valor: 2500,
      passageiro: { nome: 'Passageiro Teste' },
      motorista: { nome: 'Motorista Teste' },
    });
  });

  it('rejects available rides for passengers', async () => {
    await expect(service.available(passenger, token)).rejects.toBeInstanceOf(ForbiddenException);
    expect(supabase.getUserClient).not.toHaveBeenCalled();
  });

  it('loads only unassigned requested rides for drivers', async () => {
    const query = queryChain({
      data: [{ id: 'ride-1', passageiro_id: 'passenger-1', origem_coords: { type: 'Point' }, destino_coords: null, valor_total: 2500, forma_pagamento: 'DINHEIRO', status: 'SOLICITADA', criado_em: '2026-09-20T10:00:00Z' }],
      error: null,
    });
    supabase.getUserClient.mockReturnValue({ from: jest.fn().mockReturnValue(query) });

    const result = await service.available(driver, token);

    expect(query.eq).toHaveBeenCalledWith('status', 'SOLICITADA');
    expect(query.is).toHaveBeenCalledWith('motorista_id', null);
    expect(query.order).toHaveBeenCalledWith('criado_em', { ascending: false });
    expect(result.rides[0]).toMatchObject({ rideId: 'ride-1', valor: 2500, status: 'SOLICITADA' });
  });

  it('accepts a requested ride and applies the race-safe predicates', async () => {
    const current = queryChain({
      data: { id: 'ride-1', passageiro_id: 'passenger-1', motorista_id: null, status: 'SOLICITADA' },
      error: null,
    });
    const active = queryChain({ data: [], error: null });
    const update = queryChain({
      data: { id: 'ride-1', passageiro_id: 'passenger-1', motorista_id: 'driver-1', status: 'ACEITA' },
      error: null,
    });
    const client = {
      from: jest.fn()
        .mockReturnValueOnce(current)
        .mockReturnValueOnce(active)
        .mockReturnValueOnce(update),
    };
    supabase.getUserClient.mockReturnValue(client);

    const result = await service.accept('ride-1', driver, token);

    expect(update.update).toHaveBeenCalledWith({ status: 'ACEITA', motorista_id: 'driver-1' });
    expect(update.eq).toHaveBeenCalledWith('status', 'SOLICITADA');
    expect(update.is).toHaveBeenCalledWith('motorista_id', null);
    expect(result).toEqual({ rideId: 'ride-1', status: 'ACEITA', passageiroId: 'passenger-1', motoristaId: 'driver-1' });
  });

  it('rejects an accept when the current ride was already taken', async () => {
    const current = queryChain({
      data: { id: 'ride-1', passageiro_id: 'passenger-1', motorista_id: 'driver-2', status: 'ACEITA' },
      error: null,
    });
    supabase.getUserClient.mockReturnValue({ from: jest.fn().mockReturnValue(current) });

    await expect(service.accept('ride-1', driver, token)).rejects.toBeInstanceOf(BadRequestException);
    expect(current.update).not.toHaveBeenCalled();
  });

  it('rejects a race where start no longer matches ACEITA + current driver', async () => {
    const current = queryChain({
      data: { id: 'ride-1', passageiro_id: 'passenger-1', motorista_id: 'driver-1', status: 'ACEITA' },
      error: null,
    });
    const update = queryChain({ data: null, error: { message: '0 rows returned' } });
    supabase.getUserClient.mockReturnValue({ from: jest.fn().mockReturnValueOnce(current).mockReturnValueOnce(update) });

    await expect(service.start('ride-1', driver, token)).rejects.toBeInstanceOf(BadRequestException);
    expect(update.update).toHaveBeenCalledWith({ status: 'EM_ANDAMENTO' });
    expect(update.eq).toHaveBeenCalledWith('status', 'ACEITA');
    expect(update.eq).toHaveBeenCalledWith('motorista_id', 'driver-1');
  });

  it('cancels only when passenger and state predicates still match', async () => {
    const current = queryChain({
      data: { id: 'ride-1', passageiro_id: 'passenger-1', motorista_id: null, status: 'SOLICITADA' },
      error: null,
    });
    const update = queryChain({
      data: { id: 'ride-1', passageiro_id: 'passenger-1', motorista_id: null, status: 'CANCELADA' },
      error: null,
    });
    supabase.getUserClient.mockReturnValue({ from: jest.fn().mockReturnValueOnce(current).mockReturnValueOnce(update) });

    await service.cancel('ride-1', passenger, token);

    expect(update.update).toHaveBeenCalledWith({ status: 'CANCELADA' });
    expect(update.eq).toHaveBeenCalledWith('passageiro_id', 'passenger-1');
    expect(update.in).toHaveBeenCalledWith('status', ['SOLICITADA', 'ACEITA']);
  });

  it('rejects cancellation by a driver', async () => {
    await expect(service.cancel('ride-1', driver, token)).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('persists a cash ride with server-side fare and commission', async () => {
    const profile = queryChain({ data: { id: 'passenger-1' }, error: null });
    const insert = queryChain({ data: { id: 'ride-1' }, error: null });
    supabase.getUserClient.mockReturnValue({
      from: jest.fn()
        .mockReturnValueOnce(profile)
        .mockReturnValueOnce(insert),
    });

    const result = await service.request({
      destination: 'Centro',
      category: 'confort',
      paymentMethod: 'cash',
      originLat: 12.3,
      originLng: -15.4,
      destinationLat: 12.4,
      destinationLng: -15.5,
    }, passenger, token);

    expect(insert.insert).toHaveBeenCalledWith(expect.objectContaining({
      passageiro_id: 'passenger-1',
      valor_total: 3500,
      valor_comissao: 700,
      forma_pagamento: 'DINHEIRO',
      status: 'SOLICITADA',
    }));
    expect(result).toMatchObject({ rideId: 'ride-1', persisted: true, estimatedFare: 3500 });
  });

  it.each(['orangeMoney', 'mtnMoney'])(
    'rejects the unintegrated electronic ride payment method %s before any database call',
    async (paymentMethod) => {
      await expect(service.request({
        destination: 'Centro',
        category: 'taxi',
        paymentMethod,
        originLat: 12.3,
        originLng: -15.4,
        destinationLat: 12.4,
        destinationLng: -15.5,
      }, passenger, token)).rejects.toThrow(
        'Pagamento eletrónico indisponível para corridas. Por enquanto, escolha dinheiro.',
      );

      expect(supabase.getUserClient).not.toHaveBeenCalled();
    },
  );

  it('defaults new ride requests to cash', async () => {
    const profile = queryChain({ data: { id: 'passenger-1' }, error: null });
    const insert = queryChain({ data: { id: 'ride-1' }, error: null });
    supabase.getUserClient.mockReturnValue({
      from: jest.fn().mockReturnValueOnce(profile).mockReturnValueOnce(insert),
    });

    await service.request({
      destination: 'Centro',
      originLat: 12.3,
      originLng: -15.4,
    }, passenger, token);

    expect(insert.insert).toHaveBeenCalledWith(expect.objectContaining({
      forma_pagamento: 'DINHEIRO',
    }));
  });

  it('requires both destination coordinates together', async () => {
    await expect(service.request({
      destination: 'Centro',
      originLat: 12,
      originLng: -15,
      destinationLat: 12.4,
    }, passenger, token)).rejects.toBeInstanceOf(BadRequestException);
  });

  it('delegates completion and settlement to WalletService', async () => {
    wallet.completeRideSettlement.mockResolvedValue({ rideId: 'ride-1', settled: true, driverCredit: 2000 });
    await expect(service.complete('ride-1', driver)).resolves.toEqual({
      rideId: 'ride-1',
      settled: true,
      driverCredit: 2000,
    });
  });
});
