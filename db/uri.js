export function getMongoUri() {
  const uri = process.env.BETTER_AUTH_DB_URI;
  if (!uri || !uri.trim()) {
    throw new Error('BETTER_AUTH_DB_URI must be configured');
  }
  return uri.trim();
}
