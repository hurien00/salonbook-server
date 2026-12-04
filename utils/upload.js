import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Kept for serving legacy images that were uploaded before ImgBB was adopted.
export const uploadDir = path.join(__dirname, '..', 'uploads');
try {
  if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
  }
} catch (error) {
  // Serverless platforms expose a read-only filesystem. ImgBB uploads are used
  // in production, so the legacy uploads directory is optional there.
  console.warn('Could not create uploads directory:', error.message);
}

export function isValidHttpUrl(value) {
  if (!value || typeof value !== 'string') return false;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function removeLocalUploadIfExists(imageUrl) {
  if (!imageUrl || typeof imageUrl !== 'string') return;
  const marker = '/uploads/';
  const idx = imageUrl.indexOf(marker);
  if (idx === -1) return;

  const fileName = path.basename(imageUrl.slice(idx + marker.length));
  if (!fileName) return;

  const fullPath = path.join(uploadDir, fileName);
  if (fullPath.startsWith(uploadDir) && fs.existsSync(fullPath)) {
    fs.unlink(fullPath, (err) => {
      if (err) console.warn('Could not remove old upload:', err.message);
    });
  }
}
