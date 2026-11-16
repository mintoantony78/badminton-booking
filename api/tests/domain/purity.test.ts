import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const DOMAIN_DIR = join(process.cwd(), 'src', 'domain');
const BANNED = ['../infra', '../routes', '../services', 'mysql2', 'express'];

/** Recursively lists every .ts file under dir, including nested subdirectories. */
function listTsFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...listTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(full);
    }
  }
  return results;
}

function scanForOffenders(dir: string): string[] {
  const offenders: string[] = [];
  for (const file of listTsFiles(dir)) {
    const source = readFileSync(file, 'utf8');
    for (const banned of BANNED) {
      if (source.includes(banned)) offenders.push(`${file} imports ${banned}`);
    }
  }
  return offenders;
}

describe('domain purity', () => {
  it('never imports infrastructure, routes, the database driver or the web framework, in any subdirectory', () => {
    expect(scanForOffenders(DOMAIN_DIR)).toEqual([]);
  });

  it('catches a real violation planted in a nested subdirectory', () => {
    const nestedDir = join(DOMAIN_DIR, '__purity_test_tmp__');
    const nestedFile = join(nestedDir, 'offender.ts');
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(nestedFile, "import mysql from 'mysql2/promise';\n", 'utf8');
    try {
      expect(scanForOffenders(DOMAIN_DIR)).toContain(`${nestedFile} imports mysql2`);
    } finally {
      rmSync(nestedDir, { recursive: true, force: true });
    }
  });
});
