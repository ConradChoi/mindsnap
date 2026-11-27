import { describe, expect, it } from 'vitest';
import { schemaFiles } from '../src/db/apply.js';

describe('schemaFiles', () => {
  it('keeps NN-name.sql in order and drops macOS metadata and other files', () => {
    expect(schemaFiles(['._00-roles.sql', '02-schema.sql', '00-roles.sql', '._02-schema.sql', 'README.md', '01-auth.sql', '.DS_Store', 'x.sql'])).toEqual([
      '00-roles.sql',
      '01-auth.sql',
      '02-schema.sql',
    ]);
  });
});
