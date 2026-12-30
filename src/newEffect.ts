/*
 * "New FX": asks a few questions, creates the source files, and declares the effect in user_fx.js.
 */

import * as vscode from 'vscode';
import * as path from 'path';
import { declaration, Effect, effectFiles, effectNames, identifier, insertEffect, isNumber, Kind, Option, Platform, readConfig } from './effectFiles';

interface Item extends vscode.QuickPickItem { run?: () => Promise<unknown> | unknown; back?: boolean }
const BACK = Symbol('back');

const STARTS: Array<{ label: string; description: string; platform: Platform; sample: boolean; sprite?: boolean }> = [
  { label: 'Amiga OCS: empty project', description: 'empty init and update routines', platform: 'OCS', sample: false },
  { label: 'Amiga OCS: sample screen with a basic copper list', description: 'bitplanes, palette, 1 pixel at the center', platform: 'OCS', sample: true },
  { label: 'Amiga OCS: sample screen with a moving sprite', description: 'the same, and a ball that bounces', platform: 'OCS', sample: true, sprite: true },
  { label: 'Atari ST: empty project', description: 'empty init and update routines', platform: 'ST', sample: false },
  { label: 'Atari ST: sample low resolution screen, 320x200', description: 'palette, 1 pixel at the center', platform: 'ST', sample: true },
  { label: 'Atari STE: empty project', description: 'empty init and update routines', platform: 'STE', sample: false },
  { label: 'Atari STE: sample low resolution screen, 320x200', description: 'palette, 1 pixel at the center', platform: 'STE', sample: true }
];

const KINDS: Array<{ label: string; description: string; language: Kind }> = [
  { label: 'Assembly', description: 'one .asm file: init and update are called by M68KWB', language: 'asm' },
  { label: 'Assembly and JavaScript', description: 'a JavaScript class calls the routines of the .asm file', language: 'both' },
  { label: 'JavaScript', description: 'to try an algorithm before writing it in assembly', language: 'js' }
];

const kindOf = (e: Effect) => KINDS.find(k => k.language === e.kind)!.label;
const startOf = (e: Effect) => STARTS.find(s => s.platform === e.platform && s.sample === e.sample && !!s.sprite === e.sprite)!.label;

/** Folder of index.html and user_fx.js: the one of the selected folder, or the one of the workspace */
async function findRoot(selected?: vscode.Uri): Promise<vscode.Uri | undefined> {
  const files = await vscode.workspace.findFiles('**/user_fx.js', '**/node_modules/**', 20);
  const roots = files.map(f => vscode.Uri.joinPath(f, '..'));
  const from = selected ?? vscode.window.activeTextEditor?.document.uri;
  const inside = from && roots.find(r => (from.path + '/').startsWith(r.path + '/'));
  if (inside || roots.length < 2) { return inside ?? roots[0]; }
  const choice = await vscode.window.showQuickPick(roots.map(r => ({ label: vscode.workspace.asRelativePath(r), root: r })), { title: 'New FX', placeHolder: 'Which M68KWB folder?' });
  return choice?.root;
}

function pick<T extends Item>(items: T[], options: { title: string; step?: number; placeholder: string; active?: T; back?: boolean }): Promise<T | typeof BACK | undefined> {
  return new Promise(resolve => {
    const box = vscode.window.createQuickPick<T>();
    Object.assign(box, { title: options.title, step: options.step, totalSteps: options.step && 4, placeholder: options.placeholder, items, matchOnDescription: true, matchOnDetail: true, ignoreFocusOut: true });
    if (options.active) { box.activeItems = [options.active]; }
    if (options.back) { box.buttons = [vscode.QuickInputButtons.Back]; }
    box.onDidTriggerButton(() => { resolve(BACK); box.dispose(); });
    box.onDidAccept(() => { if (box.selectedItems[0]) { resolve(box.selectedItems[0]); box.dispose(); } });
    box.onDidHide(() => { resolve(undefined); box.dispose(); });
    box.show();
  });
}

export async function newEffect(selected: vscode.Uri | undefined, debug: (source: vscode.Uri) => Promise<void>): Promise<void> {
  const root = await findRoot(selected);
  if (!root) {
    const open = 'Open Folder...';
    if (await vscode.window.showErrorMessage('No user_fx.js here. Open the folder of M68KWB first: the one that contains index.html.', open) === open) { await vscode.commands.executeCommand('workbench.action.files.openFolder'); }
    return;
  }
  const read = async (name: string) => Buffer.from(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(root, name))).toString('utf8');
  const list = await vscode.workspace.openTextDocument(vscode.Uri.joinPath(root, 'user_fx.js'));
  insertEffect(list.getText(), ''); // fails now rather than after the questions
  const names = effectNames(list.getText()).map(n => n.toUpperCase());
  const config = await read('config.js').catch(() => '');
  const ownOptions = (await read('src/core/main.js').catch(() => '')).includes('main_applyFXConfig'); // older version of M68KWB otherwise

  // a folder was selected in the Explorer
  const inside = selected && (selected.path + '/').startsWith(root.path + '/') ? path.posix.relative(root.path, selected.path) : '';
  const parent = inside || 'fx';
  const exists = async (folder: string) => { try { await vscode.workspace.fs.stat(vscode.Uri.joinPath(root, folder)); return true; } catch { return false; } };

  const effect: Effect = { name: '', platform: 'OCS', kind: 'asm', sample: true, sprite: false, folder: '', bitplanes: 1, height: 256, double: false, startPaused: false, clickToStart: false, hasAudio: false, defines: [], config: {} };
  let ownFolder = false; // chosen by the user: doesn't follow the name

  const askName = async () => {
    const name = await vscode.window.showInputBox({
      title: 'New FX (1/4)', prompt: 'Name of the FX, as displayed in the list of M68KWB', value: effect.name, ignoreFocusOut: true,
      validateInput: async text => {
        text = text.trim();
        if (!text) { return 'A name is needed'; }
        if (!/[A-Za-z0-9]/.test(identifier(text)) || identifier(text) === 'effect' && !/effect/i.test(text)) { return 'Use at least one letter or digit'; }
        if (names.includes(text.toUpperCase()) || names.includes('FX_' + identifier(text).toUpperCase())) { return 'This name is already used in user_fx.js'; }
        if (!ownFolder && await exists(`${parent}/${identifier(text)}`)) { return `The folder ${parent}/${identifier(text)} already exists`; }
        return undefined;
      }
    });
    if (name === undefined) { return false; }
    effect.name = name.trim();
    if (!ownFolder) { effect.folder = `${parent}/${identifier(name)}`; }
    return true;
  };
  const askStart = async (back: boolean) => {
    const items = STARTS.map(s => ({ ...s }));
    const choice = await pick(items, { title: 'New FX', step: 2, placeholder: 'Platform, and what the project contains', active: items.find(s => s.platform === effect.platform && s.sample === effect.sample && !!s.sprite === effect.sprite), back });
    if (choice && choice !== BACK) {
      if (choice.platform !== effect.platform) { for (const s of ['OCS_CONFIG', 'ST_CONFIG', 'STE_CONFIG']) { delete effect.config[s]; } effect.hasAudio = false; }
      effect.platform = choice.platform; effect.sample = choice.sample; effect.sprite = !!choice.sprite;
    }
    return choice;
  };
  const askKind = async (back: boolean) => {
    const items = KINDS.map(k => ({ ...k }));
    const choice = await pick(items, { title: 'New FX', step: 3, placeholder: 'Language', active: items.find(k => k.language === effect.kind), back });
    if (choice && choice !== BACK) { effect.kind = choice.language; }
    return choice;
  };

  // The questions, one after the other. Escape stops everything, the arrow goes back
  for (let step = 1; step < 5;) {
    let answer: unknown;
    if (step === 1) { if (!await askName()) { return; } }
    else if (step === 2) { answer = await askStart(true); if (!answer) { return; } }
    else if (step === 3) { answer = await askKind(true); if (!answer) { return; } }
    else { answer = await askOptions(); if (!answer) { return; } }
    step += answer === BACK ? -1 : 1;
  }

  /** Last step: everything can be seen and changed, or left as it is. True: create the effect */
  async function askOptions(): Promise<true | typeof BACK | undefined> {
    let active: string | undefined;
    for (;;) {
      const items: Item[] = [];
      const separator = (label: string) => items.push({ label, kind: vscode.QuickPickItemKind.Separator });
      const line = (label: string, value: string, detail: string | undefined, run: () => unknown) => items.push({ label, description: value, detail, run });
      const toggle = (label: string, key: 'double' | 'startPaused' | 'clickToStart' | 'hasAudio', detail: string) => line(label, effect[key] ? 'yes' : 'no', detail, () => { effect[key] = !effect[key]; });

      items.push({ label: '$(check) Create the FX', description: `${effect.folder}/${Object.keys(effectFiles(effect)).join(', ')}` });
      separator('project');
      line('Name', effect.name, undefined, askName);
      line('Platform', startOf(effect), undefined, () => askStart(false));
      line('Language', kindOf(effect), undefined, () => askKind(false));
      line('Folder', effect.folder, undefined, async () => {
        const folder = await vscode.window.showInputBox({
          title: 'Folder', prompt: 'Relative to the folder of index.html', value: effect.folder, ignoreFocusOut: true,
          validateInput: async text => {
            if (!/^[^\\:*?"<>|]+$/.test(text.trim()) || text.split('/').some(p => !p.trim() || p === '..' || p === '.')) { return 'A path such as fx/amiga/my_effect'; }
            for (const name of Object.keys(effectFiles(effect))) { if (await exists(`${text.trim()}/${name}`)) { return `${text.trim()}/${name} already exists`; } }
            return undefined;
          }
        });
        if (folder) { effect.folder = folder.trim(); ownFolder = true; }
      });
      if (effect.sample) {
        separator('screen');
        if (effect.platform === 'OCS') {
          line('Bitplanes', `${effect.bitplanes} (${1 << effect.bitplanes} colours)`, undefined, async () => {
            const n = await vscode.window.showQuickPick(['1', '2', '3', '4', '5'], { title: 'Bitplanes', ignoreFocusOut: true });
            if (n) { effect.bitplanes = Number(n); }
          });
          line('Height', `${effect.height} lines`, undefined, async () => {
            const n = await vscode.window.showQuickPick([{ label: '256', description: 'full PAL screen' }, { label: '180', description: 'the default of AMIGA_GetScreenHelper' }], { title: 'Height', ignoreFocusOut: true });
            if (n) { effect.height = Number(n.label); }
          });
        }
        toggle('Double buffer', 'double', 'Draws in one screen while the other one is displayed');
      }
      separator('start');
      toggle('Start paused', 'startPaused', 'Leaves time to place breakpoints. The "p" key resumes');
      toggle('Click to start', 'clickToStart', 'Browsers need a click before they play sound');
      if (effect.platform === 'STE') { toggle('Audio', 'hasAudio', 'The FX uses the DMA sound of the STE'); }
      line('Zoom', effect.zoom ? `${effect.zoom}%` : 'not set', undefined, async () => {
        const zoom = await vscode.window.showInputBox({ title: 'Zoom', prompt: 'From 100 to 200. Empty: not set', value: String(effect.zoom ?? ''), ignoreFocusOut: true, validateInput: t => !t || /^\d+$/.test(t) && +t >= 100 && +t <= 200 ? undefined : 'From 100 to 200' });
        if (zoom !== undefined) { effect.zoom = zoom ? Number(zoom) : undefined; }
      });
      if (ownOptions) {
        separator('options of config.js, for this FX only');
        if (effect.kind !== 'js') {
          line('Defines', effect.defines.map(d => `${d.name}=${d.value}`).join(', ') || 'none', 'Constants for IFD, IFND, IFEQ... added to the ones of config.js', async () => {
            const valid = (t: string) => t.split(',').map(d => d.trim()).filter(d => d).map(d => d.match(/^([A-Za-z_]\w*)(?:\s*=\s*(-?\d+))?$/));
            const text = await vscode.window.showInputBox({ title: 'Defines', prompt: 'For instance: DEBUG, SPEED=3', value: effect.defines.map(d => `${d.name}=${d.value}`).join(', '), ignoreFocusOut: true, validateInput: t => valid(t).every(d => d) ? undefined : 'Names separated by commas, with an integer value if needed: DEBUG, SPEED=3' });
            if (text !== undefined) { effect.defines = valid(text).map(d => ({ name: d![1], value: d![2] ?? '1' })); }
          });
        }
        const sections = [...effect.kind === 'js' ? [] : ['ASSEMBLER_CONFIG'], 'CPU_CONFIG', effect.platform + '_CONFIG'];
        for (const option of readConfig(config, sections)) { configLine(option, line); }
      }

      const choice = await pick(items, { title: `New FX: ${effect.name}`, step: 4, placeholder: 'Enter creates the FX. Or select what you want to change', active: items.find(i => active && i.label.endsWith(active)) ?? items[0], back: true });
      if (!choice || choice === BACK) { return choice; }
      if (!choice.run) {
        const taken = await firstExisting();
        if (!taken) { return true; }
        vscode.window.showErrorMessage(`${taken} already exists: change the name or the folder`);
        continue;
      }
      await choice.run();
      active = choice.label.replace('$(circle-filled) ', '');
    }
  }

  function configLine(option: Option, line: (label: string, value: string, detail: string | undefined, run: () => unknown) => void) {
    const { section, name, value } = option, own = effect.config[section]?.[name];
    const set = (v: string) => {
      const options = effect.config[section] ??= {};
      if (v.replace(/\s/g, '') === value.replace(/\s/g, '')) { delete options[name]; } else { options[name] = v; }
      if (!Object.keys(options).length) { delete effect.config[section]; }
    };
    line((own ? '$(circle-filled) ' : '') + name, own ? `${own}  (config.js: ${value})` : value, option.comment || undefined, async () => {
      if (/^(true|false)$/.test(value)) { set((own ?? value) === 'true' ? 'false' : 'true'); return; }
      const text = await vscode.window.showInputBox({ title: `${section}.${name}`, prompt: option.comment.slice(0, 300), value: own ?? value, ignoreFocusOut: true, validateInput: t => isNumber(t.trim().replace(/\$/g, '0x')) ? undefined : 'A number, such as 1000, $3e8 or 512*1024' });
      if (text !== undefined) { set(text.trim().replace(/\$/g, '0x')); }
    });
  }

  async function firstExisting(): Promise<string | undefined> {
    for (const name of Object.keys(effectFiles(effect))) { if (await exists(`${effect.folder}/${name}`)) { return `${effect.folder}/${name}`; } }
    return undefined;
  }

  // Files, with the same ends of lines as user_fx.js
  const crlf = list.eol === vscode.EndOfLine.CRLF, sources: vscode.Uri[] = [];
  for (const [name, text] of Object.entries(effectFiles(effect))) {
    const uri = vscode.Uri.joinPath(root, effect.folder, name);
    await vscode.workspace.fs.writeFile(uri, Buffer.from(crlf ? text.replace(/\n/g, '\r\n') : text, 'utf8'));
    sources.push(uri);
  }

  // Declaration
  const edit = new vscode.WorkspaceEdit();
  for (const { offset, text } of insertEffect(list.getText(), declaration(effect))) { edit.insert(list.uri, list.positionAt(offset), crlf ? text.replace(/\n/g, '\r\n') : text); }
  if (!await vscode.workspace.applyEdit(edit) || !await list.save()) { throw new Error('user_fx.js could not be changed. The source files are created: declare them in user_fx.js'); }

  await vscode.window.showTextDocument(sources[0], { preview: false });
  const DEBUG = 'Debug', SHOW = 'Show in user_fx.js';
  const answer = await vscode.window.showInformationMessage(`${effect.name} is created and declared in user_fx.js. F5 starts it.`, DEBUG, SHOW);
  if (answer === DEBUG) { await debug(sources[0]); }
  if (answer === SHOW) {
    const editor = await vscode.window.showTextDocument(list);
    const at = list.positionAt(list.getText().indexOf(JSON.stringify(effect.name)));
    editor.selection = new vscode.Selection(at, at);
    editor.revealRange(new vscode.Range(at, at), vscode.TextEditorRevealType.InCenter);
  }
}
