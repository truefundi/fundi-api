import {
  BadGatewayException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { GeocodingService } from './geocoding.service';

describe('GeocodingService', () => {
  const createService = () =>
    new GeocodingService({
      get: jest.fn((_key: string, defaultValue?: string) => defaultValue),
    } as unknown as ConfigService);

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('returns coordinates and display name from the configured provider response', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify([
          {
            lat: '-1.9536',
            lon: '30.0606',
            display_name: 'Kimihurura, Kigali, Rwanda',
          },
        ]),
        { status: 200 },
      ),
    );
    const service = createService();

    await expect(service.geocodeMany(['Kimihurura, Kigali'])).resolves.toEqual([
      {
        query: 'Kimihurura, Kigali',
        displayName: 'Kimihurura, Kigali, Rwanda',
        latitude: -1.9536,
        longitude: 30.0606,
      },
    ]);
    const [request, options] = fetch.mock.calls[0];
    expect(new URL(String(request)).searchParams.get('q')).toBe(
      'Kimihurura, Kigali',
    );
    expect(options).toEqual(
      expect.objectContaining({
        headers: { 'User-Agent': 'FundiBackend/0.1.0' },
      }),
    );
  });

  it('returns Photon suggestions and applies an optional map bias', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          features: [
            {
              geometry: { coordinates: [30.0606, -1.9536] },
              properties: {
                name: 'Kimihurura',
                district: 'Gasabo',
                city: 'Kigali',
                country: 'Rwanda',
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );

    await expect(
      createService().suggest('Kimihurura', {
        latitude: -1.95,
        longitude: 30.06,
      }),
    ).resolves.toEqual([
      {
        query: 'Kimihurura',
        displayName: 'Kimihurura, Gasabo, Kigali, Rwanda',
        latitude: -1.9536,
        longitude: 30.0606,
      },
    ]);

    const [request] = fetch.mock.calls[0];
    const params = new URL(String(request)).searchParams;
    expect(params.get('q')).toBe('Kimihurura');
    expect(params.get('lat')).toBe('-1.95');
    expect(params.get('lon')).toBe('30.06');
    expect(params.get('limit')).toBe('5');
  });

  it('reports a clear error if the provider cannot find the requested place', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(JSON.stringify([]), { status: 200 }));

    await expect(
      createService().geocodeMany(['Unknown Place']),
    ).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('rejects malformed or out-of-range provider coordinates', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        new Response(
          JSON.stringify([
            { lat: null, lon: '200', display_name: 'Invalid place result' },
          ]),
          { status: 200 },
        ),
      );

    await expect(
      createService().geocodeMany(['Invalid place']),
    ).rejects.toBeInstanceOf(BadGatewayException);
  });

  it('reports provider network failures as service unavailable', async () => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('network down'));

    await expect(
      createService().geocodeMany(['Kigali']),
    ).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('returns ranked typeahead suggestions biased to the selected map area', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              geometry: { type: 'Point', coordinates: [30.0606, -1.9536] },
              properties: {
                name: 'Kimihurura',
                city: 'Kigali',
                country: 'Rwanda',
              },
            },
            {
              geometry: { type: 'Point', coordinates: [30.07, -1.95] },
              properties: {
                name: 'Kimihurura Sector',
                district: 'Gasabo',
                country: 'Rwanda',
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );

    await expect(
      createService().suggest('Kimihurura', {
        latitude: -1.95,
        longitude: 30.06,
      }),
    ).resolves.toEqual([
      {
        query: 'Kimihurura',
        displayName: 'Kimihurura, Kigali, Rwanda',
        latitude: -1.9536,
        longitude: 30.0606,
      },
      {
        query: 'Kimihurura',
        displayName: 'Kimihurura Sector, Gasabo, Rwanda',
        latitude: -1.95,
        longitude: 30.07,
      },
    ]);

    const [request, options] = fetch.mock.calls[0];
    const url = new URL(String(request));
    expect(url.hostname).toBe('photon.komoot.io');
    expect(url.searchParams.get('q')).toBe('Kimihurura');
    expect(url.searchParams.get('limit')).toBe('5');
    expect(url.searchParams.get('lat')).toBe('-1.95');
    expect(url.searchParams.get('lon')).toBe('30.06');
    expect(options).toEqual(
      expect.objectContaining({
        headers: { 'User-Agent': 'FundiBackend/0.1.0' },
      }),
    );
  });

  it('discards invalid suggestion coordinates and reports provider failures', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              geometry: { type: 'Point', coordinates: [250, 95] },
              properties: { name: 'Invalid place' },
            },
          ],
        }),
        { status: 200 },
      ),
    );
    await expect(createService().suggest('Invalid place')).resolves.toEqual([]);

    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response('unavailable', { status: 503 }));
    await expect(createService().suggest('Kigali')).rejects.toBeInstanceOf(
      BadGatewayException,
    );
  });
});
