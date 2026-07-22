/// Matches the static serving root in main.ts (public/{folderName}/{id}.{ext}
/// served at /{folderName}/{id}.{ext}, since public/images/... already
/// carries "images" as its own top-level folder).
export function imageUrl(image: { id: string; folderName: string; ext: string } | null): string | null {
  return image ? `/images/${image.folderName}/${image.id}.${image.ext}` : null;
}
