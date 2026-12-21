const base = {
  testEnvironment: 'node',
  rootDir: __dirname,
  transform: { '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json' }] },
};

module.exports = {
  projects: [
    { ...base, displayName: 'unit', testMatch: ['<rootDir>/test/unit/**/*.spec.ts'] },
    // runs against the Compose stand, see `make verify`
    { ...base, displayName: 'stand', testMatch: ['<rootDir>/test/stand/**/*.spec.ts'] },
  ],
};
