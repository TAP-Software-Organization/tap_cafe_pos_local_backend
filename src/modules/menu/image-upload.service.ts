import { Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { mkdir, unlink, writeFile } from 'fs/promises';
import { join } from 'path';
import { PrismaService } from '../../common/prisma/prisma.service';
import { httpFail } from '../../common/utils/http-fail';
import { imageUrl } from '../../common/utils/image-url';
import type { ImageFolder } from './image-folder';

// Deliberately no SVG: it can carry inline <script>, and images are served
// same-origin as static files with CSP disabled — an uploaded SVG would be a
// stored-XSS vector. Only raster formats are accepted.
const MIME_TO_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

@Injectable()
export class ImageUploadService {
  constructor(private readonly prisma: PrismaService) {}

  async upload(folder: ImageFolder, file: Express.Multer.File) {
    if (!file?.buffer?.length) {
      httpFail(400, 'File is required');
    }

    const ext = MIME_TO_EXT[file.mimetype];
    if (!ext) {
      httpFail(400, 'Unsupported image type — use JPEG, PNG, WebP, GIF, or SVG');
    }

    const id = randomUUID();
    const dir = join(process.cwd(), 'public', 'images', folder);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, `${id}.${ext}`), file.buffer);

    const image = await this.prisma.image.create({
      data: { id, folderName: folder, ext },
    });

    return {
      id: image.id,
      folderName: image.folderName,
      ext: image.ext,
      imageUrl: imageUrl(image),
    };
  }

  /// Hard-delete: removes the DB row and the file on disk.
  /// Refuses while any live menu entity still points at it — clear/replace
  /// imageId on that entity first (which then calls deleteIfOrphaned).
  async delete(id: string) {
    const image = await this.prisma.image.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            categories: true,
            dishes: true,
            combos: true,
            extras: true,
          },
        },
      },
    });
    if (!image) {
      httpFail(404, 'Image not found');
    }

    const attached =
      image!._count.categories +
      image!._count.dishes +
      image!._count.combos +
      image!._count.extras;
    if (attached > 0) {
      httpFail(409, 'Image is still attached to a menu item — clear or replace imageId first');
    }

    await this.removeFileAndRow(image!);
    return { deleted: true, id };
  }

  /// After an entity's imageId changes (or is cleared), drop the previous
  /// image if nothing else still references it. Order-item snapshots keep
  /// the row alive so historical tickets retain their image URLs.
  async deleteIfOrphaned(id: string | null | undefined) {
    if (!id) return;

    const image = await this.prisma.image.findUnique({
      where: { id },
      include: {
        _count: {
          select: {
            categories: true,
            dishes: true,
            combos: true,
            extras: true,
            orderItems: true,
            childImages: true,
          },
        },
      },
    });
    if (!image) return;

    const stillUsed =
      image._count.categories +
      image._count.dishes +
      image._count.combos +
      image._count.extras +
      image._count.orderItems +
      image._count.childImages;
    if (stillUsed > 0) return;

    await this.removeFileAndRow(image);
  }

  private async removeFileAndRow(image: { id: string; folderName: string; ext: string }) {
    const path = join(process.cwd(), 'public', 'images', image.folderName, `${image.id}.${image.ext}`);
    try {
      await unlink(path);
    } catch {
      // File may already be missing — still drop the DB row.
    }
    await this.prisma.image.delete({ where: { id: image.id } });
  }
}
