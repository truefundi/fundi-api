import {
  BadGatewayException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';

export interface GeocodedLocation {
  query: string;
  displayName: string;
  latitude: number;
  longitude: number;
}

export interface LocationSuggestion extends GeocodedLocation {}

@Injectable()
export class GeocodingService {
  private lastRequestAt = 0;
  private rateLimitQueue: Promise<void> = Promise.resolve();

  constructor(private readonly config: ConfigService) {}

  async geocodeMany(locations: string[]): Promise<GeocodedLocation[]> {
    const results: GeocodedLocation[] = [];
    for (const location of locations) {
      await this.waitForRateLimit();
      results.push(await this.geocode(location));
    }
    return results;
  }

  async suggest(
    query: string,
    bias?: { latitude: number; longitude: number },
  ): Promise<LocationSuggestion[]> {
    const endpoint = this.config.get<string>(
      'geocoding.suggestionsEndpoint',
      'https://photon.komoot.io/api/',
    );
    const userAgent = this.config.get<string>(
      'geocoding.userAgent',
      'FundiBackend/0.1.0',
    );
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new ServiceUnavailableException(
        'The location suggestion provider endpoint is not a valid URL.',
      );
    }
    url.searchParams.set('q', query);
    url.searchParams.set('limit', '5');
    url.searchParams.set('lang', 'en');
    if (bias) {
      url.searchParams.set('lat', String(bias.latitude));
      url.searchParams.set('lon', String(bias.longitude));
    }

    await this.waitForRateLimit();
    let response: Response;
    try {
      response = await fetch(url, {
        headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      throw new ServiceUnavailableException(
        `Location suggestions failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      throw new BadGatewayException(
        `The location suggestion provider returned HTTP ${response.status}.`,
      );
    }

    let collection: unknown;
    try {
      collection = await response.json();
    } catch {
      throw new BadGatewayException(
        'The location suggestion provider returned an invalid response.',
      );
    }
    if (
      typeof collection !== 'object' ||
      collection === null ||
      !('features' in collection) ||
      !Array.isArray(collection.features)
    ) {
      throw new BadGatewayException(
        'The location suggestion provider returned an invalid response.',
      );
    }

    const suggestions: LocationSuggestion[] = [];
    for (const feature of collection.features) {
      if (
        typeof feature !== 'object' ||
        feature === null ||
        !('geometry' in feature) ||
        !('properties' in feature)
      ) {
        continue;
      }
      const { geometry, properties } = feature;
      if (
        typeof geometry !== 'object' ||
        geometry === null ||
        !('coordinates' in geometry) ||
        !Array.isArray(geometry.coordinates) ||
        typeof properties !== 'object' ||
        properties === null
      ) {
        continue;
      }
      const [longitude, latitude] = geometry.coordinates;
      if (
        typeof latitude !== 'number' ||
        typeof longitude !== 'number' ||
        !Number.isFinite(latitude) ||
        !Number.isFinite(longitude) ||
        latitude < -90 ||
        latitude > 90 ||
        longitude < -180 ||
        longitude > 180
      ) {
        continue;
      }

      const fields = properties as Record<string, unknown>;
      const street =
        typeof fields.street === 'string' ? fields.street : undefined;
      const houseNumber =
        typeof fields.housenumber === 'string'
          ? fields.housenumber
          : undefined;
      const name = typeof fields.name === 'string' ? fields.name : undefined;
      const displayName = [
        name,
        houseNumber && street ? `${houseNumber} ${street}` : street,
        fields.district,
        fields.city,
        fields.county,
        fields.state,
        fields.country,
      ]
        .filter((part): part is string => typeof part === 'string' && !!part)
        .filter((part, index, parts) => parts.indexOf(part) === index)
        .join(', ');
      if (!displayName) continue;

      suggestions.push({
        query,
        displayName,
        latitude,
        longitude,
      });
    }
    return suggestions;
  }

  private async geocode(query: string): Promise<GeocodedLocation> {
    const endpoint = this.config.get<string>(
      'geocoding.endpoint',
      'https://nominatim.openstreetmap.org/search',
    );
    const userAgent = this.config.get<string>(
      'geocoding.userAgent',
      'FundiBackend/0.1.0',
    );
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new ServiceUnavailableException(
        'The geocoding provider endpoint is not a valid URL.',
      );
    }
    url.searchParams.set('format', 'jsonv2');
    url.searchParams.set('limit', '1');
    url.searchParams.set('q', query);

    let response: Response;
    try {
      response = await fetch(url, {
        headers: { 'User-Agent': userAgent },
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      throw new ServiceUnavailableException(
        `Location lookup failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (!response.ok) {
      throw new BadGatewayException(
        `The geocoding provider returned HTTP ${response.status}.`,
      );
    }
    let rows: unknown;
    try {
      rows = await response.json();
    } catch {
      throw new BadGatewayException(
        'The geocoding provider returned an invalid response.',
      );
    }
    if (!Array.isArray(rows) || rows.length === 0) {
      throw new BadGatewayException(
        `The location "${query}" could not be found. Try a more specific place name.`,
      );
    }
    const result: unknown = rows[0];
    if (
      result === null ||
      typeof result !== 'object' ||
      !('lat' in result) ||
      !('lon' in result) ||
      !('display_name' in result)
    ) {
      throw new BadGatewayException(
        'The geocoding provider returned an invalid location.',
      );
    }
    const latitude =
      typeof result.lat === 'string' ? Number(result.lat) : Number.NaN;
    const longitude =
      typeof result.lon === 'string' ? Number(result.lon) : Number.NaN;
    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 ||
      latitude > 90 ||
      longitude < -180 ||
      longitude > 180 ||
      typeof result.display_name !== 'string'
    ) {
      throw new BadGatewayException(
        'The geocoding provider returned an invalid location.',
      );
    }
    return {
      query,
      displayName: result.display_name,
      latitude,
      longitude,
    };
  }

  private async waitForRateLimit() {
    let release!: () => void;
    const previous = this.rateLimitQueue;
    this.rateLimitQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    const delay = Math.max(0, 1100 - (Date.now() - this.lastRequestAt));
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
    this.lastRequestAt = Date.now();
    release();
  }
}
