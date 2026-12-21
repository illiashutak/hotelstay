export const ROLES = ['api', 'compute'] as const;
export type Role = (typeof ROLES)[number];

export interface AppConfig {
  role: Role;
  /** Name of this process in logs and in GET /health. */
  instance: string;
  port: number;
}

export const APP_CONFIG = Symbol('APP_CONFIG');

function isRole(value: string | undefined): value is Role {
  return ROLES.some((role) => role === value);
}

export function loadConfig(env: NodeJS.ProcessEnv): AppConfig {
  const role = env['ROLE'];
  if (!isRole(role)) {
    throw new Error(`ROLE must be one of ${ROLES.join(', ')}, got '${role ?? ''}'`);
  }
  const port = Number(env['PORT'] ?? 8000);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be a port number, got '${env['PORT'] ?? ''}'`);
  }
  return { role, port, instance: env['INSTANCE'] || role };
}
