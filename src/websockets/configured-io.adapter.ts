import { INestApplicationContext } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { ServerOptions } from 'socket.io';

function isAllowedOrigin(
  origin: string | undefined,
  host: string | undefined,
  configuredOrigins: string[],
  isProduction: boolean,
): boolean {
  // Native mobile clients may omit Origin entirely.
  if (!origin) return true;
  if (configuredOrigins.includes(origin)) return true;

  try {
    const parsed = new URL(origin);
    // React Native's WebSocket client sets Origin to the target API host itself.
    if (host && parsed.host.toLowerCase() === host.toLowerCase()) return true;

    if (!isProduction) {
      if (parsed.protocol === 'exp:') return true;
      const hostname = parsed.hostname.toLowerCase();
      if (
        hostname === 'localhost' ||
        hostname === '127.0.0.1' ||
        hostname.startsWith('192.168.') ||
        hostname.startsWith('10.') ||
        /^172\.(1[6-9]|2\d|3[0-1])\./.test(hostname)
      ) {
        return true;
      }
    }
  } catch {
    return false;
  }

  return false;
}

/** All namespaces share one transport, including cookie-authenticated admin sessions. */
export class ConfiguredIoAdapter extends IoAdapter {
  constructor(
    app: INestApplicationContext,
    private readonly config: ConfigService,
  ) {
    super(app);
  }

  createIOServer(port: number, options?: ServerOptions) {
    const origins = this.config.get<string[]>('cors.origins', [
      'http://localhost:3000',
      'http://localhost:8081',
    ]);
    const isProduction =
      this.config.get<string>('environment', 'development') === 'production';

    return super.createIOServer(port, {
      ...options,
      cors: {
        origin: (origin, callback) => {
          callback(
            null,
            isAllowedOrigin(origin, undefined, origins, isProduction),
          );
        },
        credentials: true,
      },
      // CORS alone does not protect the WebSocket transport's cookie handshake.
      allowRequest: (request, callback) => {
        const origin = request.headers.origin;
        const host = request.headers.host;
        callback(
          null,
          isAllowedOrigin(origin, host, origins, isProduction),
        );
      },
    } satisfies Partial<ServerOptions>);
  }
}
