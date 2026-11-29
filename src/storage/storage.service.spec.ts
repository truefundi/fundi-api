import { v2 as cloudinary } from 'cloudinary';
import { Writable } from 'stream';
import { StorageService } from './storage.service';

describe('StorageService (Cloudinary driver)', () => {
  const envKeys = [
    'NODE_ENV',
    'STORAGE_DRIVER',
    'CLOUDINARY_CLOUD_NAME',
    'CLOUDINARY_API_KEY',
    'CLOUDINARY_API_SECRET',
  ] as const;
  const savedEnv: Partial<Record<(typeof envKeys)[number], string>> = {};

  beforeAll(() => {
    for (const k of envKeys) savedEnv[k] = process.env[k];
  });

  afterEach(() => {
    jest.restoreAllMocks();
    for (const k of envKeys) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
  });

  const createCloudinaryStorage = () => {
    process.env.NODE_ENV = 'production';
    process.env.STORAGE_DRIVER = 'cloudinary';
    process.env.CLOUDINARY_CLOUD_NAME = 'tapfundi';
    process.env.CLOUDINARY_API_KEY = '123456789';
    process.env.CLOUDINARY_API_SECRET = 'secret-xyz';
    return new StorageService();
  };

  it('uploads image keys, generates secure_url, and deletes by public_id', async () => {
    const storage = createCloudinaryStorage();
    let capturedOptions: Record<string, unknown> | undefined;

    jest
      .spyOn(cloudinary.uploader, 'upload_stream')
      .mockImplementation(((options: Record<string, unknown>, cb: Function) => {
        capturedOptions = options;
        return new Writable({
          write(_chunk, _enc, next) {
            next();
          },
          final(done) {
            cb(null, {
              public_id: options.public_id,
              secure_url:
                'https://res.cloudinary.com/tapfundi/image/upload/technicians/t1/profile/pic.jpg',
            });
            done();
          },
        }) as unknown as ReturnType<typeof cloudinary.uploader.upload_stream>;
      }) as typeof cloudinary.uploader.upload_stream);

    const destroySpy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' } as never);

    await storage.put(
      'technicians/t1/profile/pic.jpeg',
      Buffer.from('img'),
      'image/jpeg',
    );
    expect(capturedOptions).toMatchObject({
      public_id: 'technicians/t1/profile/pic',
      resource_type: 'image',
      format: 'jpg',
      overwrite: true,
    });

    const url = await storage.getDownloadUrl('technicians/t1/profile/pic.jpeg');
    expect(url).toBe(
      'https://res.cloudinary.com/tapfundi/image/upload/v1/technicians/t1/profile/pic.jpg',
    );

    await storage.delete('technicians/t1/profile/pic.jpeg');
    expect(destroySpy).toHaveBeenCalledWith('technicians/t1/profile/pic', {
      resource_type: 'image',
      invalidate: true,
    });
  });

  it('stores PDFs as raw resources keeping their extension in public_id', async () => {
    const storage = createCloudinaryStorage();
    const destroySpy = jest
      .spyOn(cloudinary.uploader, 'destroy')
      .mockResolvedValue({ result: 'ok' } as never);

    const url = await storage.getDownloadUrl(
      'technicians/t1/documents/id-card.pdf',
    );
    expect(url).toBe(
      'https://res.cloudinary.com/tapfundi/raw/upload/v1/technicians/t1/documents/id-card.pdf',
    );

    await storage.delete('technicians/t1/documents/id-card.pdf');
    expect(destroySpy).toHaveBeenCalledWith(
      'technicians/t1/documents/id-card.pdf',
      {
        resource_type: 'raw',
        invalidate: true,
      },
    );
  });
});
