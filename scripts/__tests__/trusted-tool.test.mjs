import { afterEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ access: vi.fn(), stat: vi.fn() }));
vi.mock('node:fs', () => ({ accessSync: mocks.access, constants: { X_OK: 1 }, statSync: mocks.stat }));
import { trustedTool } from '../trusted-tool.mjs';
afterEach(() => { mocks.access.mockReset(); mocks.stat.mockReset(); });
describe('fixed build tool executables', () => {
  it('never accepts an arbitrary executable name or path', () => {
    expect(() => trustedTool('../../tmp/git')).toThrow('Unsupported');
    expect(mocks.access).not.toHaveBeenCalled();
  });
  it('fails when every allowlisted location is unavailable', () => {
    mocks.access.mockImplementation(() => { throw new Error('missing'); });
    expect(() => trustedTool('git')).toThrow('No trusted git');
    expect(mocks.access.mock.calls.map(([path]) => path)).toEqual([
      '/usr/bin/git', '/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git',
    ]);
  });
  it('rejects writable files and directories, then uses an executable fixed fallback', () => {
    mocks.stat.mockReturnValueOnce({ isFile: () => true, mode: 0o777 })
      .mockReturnValueOnce({ isFile: () => false, mode: 0o755 })
      .mockReturnValueOnce({ isFile: () => true, mode: 0o755 });
    expect(trustedTool('gh')).toBe('/usr/local/bin/gh');
  });
});
