const base = {
  testEnvironment: 'node',
  rootDir: __dirname,
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }] },
};

module.exports = {
  projects: [
    { ...base, displayName: 'unit', testMatch: ['<rootDir>/test/unit/**/*.spec.ts'] },
    // real PostgreSQL of the Compose stand, in its own database
    {
      ...base,
      displayName: 'integration',
      testMatch: ['<rootDir>/test/integration/**/*.spec.ts'],
      globalSetup: '<rootDir>/test/integration/global-setup.ts',
    },
    // the running Compose stand as a whole, see `make verify`
    { ...base, displayName: 'stand', testMatch: ['<rootDir>/test/stand/**/*.spec.ts'] },
  ],
};
