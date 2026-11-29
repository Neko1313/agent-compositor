import { link, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import {
  listWorkflowJavaScriptTemplates, listWorkflowTemplates, readNamedWorkflowJavaScriptTemplate,
  readWorkflowJavaScriptTemplate, readWorkflowTemplate, saveWorkflowJavaScriptTemplate, saveWorkflowTemplate,
} from '../../../plugins/workflows/saved.js';

const roots: string[] = [];
const userCode = 'return {scope: "user", args};\n';
const projectCode = '\uFEFF// café\r\nreturn {scope: "project", args};\r\n';

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'workflow-js-sources-'));
  roots.push(root);
  const project = join(root, 'project');
  const home = join(root, 'home');
  const projectTemplates = join(project, '.agent-compositor', 'workflow-templates');
  const userTemplates = join(home, 'workflow-templates');
  await Promise.all([mkdir(projectTemplates, { recursive: true }), mkdir(userTemplates, { recursive: true })]);
  return { root, paths: { project, home }, projectTemplates, userTemplates };
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

it('discovers exact JavaScript names separately from graphs and resolves project before user', async () => {
  const { paths, projectTemplates } = await fixture();
  const plan = { title: 'Graph', stages: [{ id: 'a', prompt: 'Inspect fixture' }] };
  await saveWorkflowTemplate(paths, 'project', 'same', plan);
  await saveWorkflowJavaScriptTemplate(paths, 'user', 'same', userCode);
  await expect(readNamedWorkflowJavaScriptTemplate(paths, 'same')).resolves.toEqual({ code: userCode, scope: 'user' });

  await saveWorkflowJavaScriptTemplate(paths, 'project', 'same', projectCode);
  await writeFile(join(projectTemplates, 'Uppercase.js'), userCode);
  await writeFile(join(projectTemplates, 'mixed-extension.JS'), userCode);
  await mkdir(join(projectTemplates, 'directory.js'));
  expect(await listWorkflowJavaScriptTemplates(paths)).toEqual([
    { name: 'same', scope: 'project' }, { name: 'same', scope: 'user' },
  ]);
  expect(await listWorkflowTemplates(paths)).toEqual([{ name: 'same', scope: 'project' }]);
  expect(await readWorkflowTemplate(paths, 'project', 'same')).toEqual(plan);
  expect(await readNamedWorkflowJavaScriptTemplate(paths, 'same')).toEqual({ code: projectCode, scope: 'project' });
  expect(await readWorkflowJavaScriptTemplate(paths, 'user', 'same')).toBe(userCode);
  await expect(readNamedWorkflowJavaScriptTemplate(paths, 'missing')).resolves.toBeUndefined();
  await expect(readNamedWorkflowJavaScriptTemplate(paths, 'uppercase')).resolves.toBeUndefined();
  await expect(readNamedWorkflowJavaScriptTemplate(paths, 'mixed-extension')).resolves.toBeUndefined();
});

it('rejects traversal, linked source and invalid project entries before user fallback', async () => {
  const { root, paths, projectTemplates, userTemplates } = await fixture();
  const outside = join(root, 'outside.js');
  await writeFile(outside, userCode);
  await saveWorkflowJavaScriptTemplate(paths, 'user', 'shared', userCode);
  await symlink(outside, join(projectTemplates, 'shared.js'));
  await link(outside, join(userTemplates, 'hard.js'));
  expect(await listWorkflowJavaScriptTemplates(paths)).toEqual([
    { name: 'hard', scope: 'user' }, { name: 'shared', scope: 'user' },
  ]);
  await expect(readNamedWorkflowJavaScriptTemplate(paths, 'shared')).rejects.toThrow('regular file');
  await expect(readWorkflowJavaScriptTemplate(paths, 'user', 'hard')).rejects.toThrow('hard link');
  await expect(readNamedWorkflowJavaScriptTemplate(paths, '../outside')).rejects.toThrow('workflow name');
  await expect(readWorkflowJavaScriptTemplate(paths, '../user', 'shared')).rejects.toThrow('scope');
  await expect(saveWorkflowJavaScriptTemplate(paths, 'project', 'shared', projectCode)).rejects.toThrow('already exists');
  expect(await readFile(outside, 'utf8')).toBe(userCode);
});

it('bounds source before execution and publishes complete source without overwrite', async () => {
  const { paths, userTemplates } = await fixture();
  const path = await saveWorkflowJavaScriptTemplate(paths, 'user', 'valid', projectCode);
  expect(await readFile(path, 'utf8')).toBe(projectCode);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  await expect(saveWorkflowJavaScriptTemplate(paths, 'user', 'valid', userCode)).rejects.toThrow('already exists');
  await writeFile(join(userTemplates, 'bad-utf8.js'), Uint8Array.from([0xC3, 0x28]));
  await writeFile(join(userTemplates, 'too-many-chars.js'), 'x'.repeat(64_001));
  await writeFile(join(userTemplates, 'too-many-bytes.js'), '界'.repeat(22_000));
  await writeFile(join(userTemplates, 'empty.js'), ' \r\n');
  await expect(readNamedWorkflowJavaScriptTemplate(paths, 'bad-utf8')).rejects.toThrow('UTF-8');
  await expect(readNamedWorkflowJavaScriptTemplate(paths, 'too-many-chars')).rejects.toThrow('64000 characters');
  await expect(readNamedWorkflowJavaScriptTemplate(paths, 'too-many-bytes')).rejects.toThrow('64 KiB');
  await expect(readNamedWorkflowJavaScriptTemplate(paths, 'empty')).rejects.toThrow('64000 characters');
  await expect(saveWorkflowJavaScriptTemplate(paths, 'user', 'surrogate', '\ud800')).rejects.toThrow('Unicode');
  expect(await readFile(path, 'utf8')).toBe(projectCode);
});
