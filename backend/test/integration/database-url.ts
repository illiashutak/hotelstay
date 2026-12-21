/** The database that integration tests create, fill and drop. Never the one of the stand. */
export const TEST_DATABASE_URL =
  process.env['TEST_DATABASE_URL'] ?? 'postgresql://app:app@localhost:5432/app_test';
