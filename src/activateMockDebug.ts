/*---------------------------------------------------------
 * Copyright (C) Microsoft Corporation. All rights reserved.
 *--------------------------------------------------------*/
/*
 * Commands, panels, hovers and values displayed in the editor.
 */

'use strict';

import * as vscode from 'vscode';
import { WorkspaceFolder, DebugConfiguration, ProviderResult } from 'vscode';
import { ask, check, ChecksPanel, MemoryPanel, RegistersPanel } from './panels';
import { ProfilerPanel } from './profiler';
import { newEffect } from './newEffect';

const SOURCES: vscode.DocumentSelector = [{ language: 'm68k' }, { pattern: '**/*.{s,S,asm,ASM,x68,i}' }];

export function activateM68kDebug(context: vscode.ExtensionContext, factory: vscode.DebugAdapterDescriptorFactory) {

  const start = (resource: vscode.Uri | undefined, noDebug: boolean) => {
    const target = resource ?? vscode.window.activeTextEditor?.document.uri;
    if (target) {
      vscode.debug.startDebugging(vscode.workspace.getWorkspaceFolder(target), {
        type: 'm68k', name: noDebug ? 'Run File' : 'Debug File', request: 'launch', program: target.fsPath, stopOnEntry: false
      }, { noDebug });
    }
  };
  const registers = new RegistersPanel(), memory = new MemoryPanel(), checks = new ChecksPanel(), profiler = new ProfilerPanel();

  // Expression designated by a menu: a variable of the Variables view, the selection of the editor, or what is under its cursor
  const target = async (item: any, prompt: string): Promise<string | undefined> => {
    if (item?.variable) { return item.variable.evaluateName ?? item.variable.name; }
    const editor = vscode.window.activeTextEditor;
    const range = editor && (editor.selection.isEmpty ? operandAt(editor.document, editor.selection.active) : editor.selection);
    const text = range ? editor!.document.getText(range) : await vscode.window.showInputBox({ prompt });
    return text?.replace(/^#/, '').trim() || undefined;
  };
  const command = (name: string, run: (item: any) => Promise<any>) => vscode.commands.registerCommand('extension.m68k-debug.' + name, async item => {
    try { await run(item); } catch (err: any) { vscode.window.showErrorMessage(err.message); }
  });

  // Visual Studio Code first displays the panels folded: unfold them once, then it remembers what the user does
  const unfold = async () => {
    if (context.globalState.get('checksShown')) { return; }
    await context.globalState.update('checksShown', true);
    await vscode.commands.executeCommand('m68kwb.checks.focus');
    await vscode.commands.executeCommand('m68kwb.memory.focus');
    await vscode.commands.executeCommand('m68kwb.registers.focus');
    await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup');
  };

  // for the menus: this folder is the one of M68KWB
  vscode.workspace.findFiles('**/user_fx.js', '**/node_modules/**', 1).then(files => vscode.commands.executeCommand('setContext', 'm68kwb.workspace', files.length > 0));

  context.subscriptions.push(
    vscode.debug.onDidStartDebugSession(s => { if (s.type === 'm68k') { setTimeout(unfold, 500); } }),
    vscode.commands.registerCommand('extension.m68k-debug.runEditorContents', (resource?: vscode.Uri) => start(resource, true)),
    vscode.commands.registerCommand('extension.m68k-debug.debugEditorContents', (resource?: vscode.Uri) => start(resource, false)),
    vscode.commands.registerCommand('extension.m68k-debug.viewMemory', async () => {
      const expression = await target(undefined, 'Address: a0, 4(a0), label+16, $dff180');
      if (!expression) { return; }
      await vscode.commands.executeCommand('m68kwb.memory.focus');
      memory.showAddress(expression);
    }),
    command('newEffect', selected => newEffect(selected instanceof vscode.Uri ? selected : undefined, async source => {
      const session = vscode.debug.activeDebugSession;
      if (session?.type === 'm68k') { await vscode.debug.stopDebugging(session); }
      start(source, false);
    })),
    command('lockRegister', async item => {
      const register = await target(item, 'Register: d3, d3.w, a0');
      if (register) { await check('lock', { register }); }
    }),
    command('protectMemory', async item => {
      const expression = await target(item, 'Memory to protect: label, 4(a0), $20000');
      if (!expression) { return; }
      await check('protect', { expression, read: false, write: true });
      await vscode.commands.executeCommand('m68kwb.checks.focus');
    }),
    command('lastChange', async item => {
      const expression = await target(item, 'Register or memory: d3, label, 4(a0)');
      if (expression) { await check('back', { expression }); }
    }),

    command('profile', async () => {
      await vscode.commands.executeCommand('m68kwb.profiler.focus');
      await profiler.record();
    }),

    profiler,
    vscode.window.registerWebviewViewProvider('m68kwb.profiler', profiler, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('m68kwb.registers', registers, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('m68kwb.checks', checks, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider('m68kwb.memory', memory, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.debug.onDidReceiveDebugSessionCustomEvent(e => {
      if (e.session.type === 'm68k' && e.event === 'm68kState') { registers.setState(e.body); memory.setState(e.body); checks.setState(e.body); profiler.setState(e.body); }
    }),
    vscode.debug.onDidTerminateDebugSession(s => { if (s.type === 'm68k') { memory.sessionEnded(); profiler.sessionEnded(); } }),

    vscode.debug.registerDebugConfigurationProvider('m68k', new M68kConfigurationProvider()),
    vscode.debug.registerDebugConfigurationProvider('m68k', {
      provideDebugConfigurations(): ProviderResult<DebugConfiguration[]> {
        return [{ name: 'Debug current M68K file', request: 'launch', type: 'm68k', program: '${file}', stopOnEntry: false }];
      }
    }, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
    vscode.debug.registerDebugAdapterDescriptorFactory('m68k', factory),

    // which part of the line is evaluated when the mouse is over it: "4(a0,d1.w)", "label", "d0.w"
    vscode.languages.registerEvaluatableExpressionProvider(SOURCES, {
      provideEvaluatableExpression(document, position) {
        const range = operandAt(document, position);
        return range ? new vscode.EvaluatableExpression(range) : undefined;
      }
    }),

    // values of the operands at the end of the current line
    vscode.languages.registerInlineValuesProvider(SOURCES, {
      async provideInlineValues(document, _viewport, ctx): Promise<vscode.InlineValue[]> {
        const line = ctx.stoppedLocation.end.line;
        try {
          const values: Array<{ name: string; text: string }> = await ask('operands', { file: document.uri.fsPath, line: line + 1 });
          const end = document.lineAt(line).range;
          return values.map(v => new vscode.InlineValueText(end, `${v.name} = ${v.text}`));
        } catch (_) { return []; }
      }
    })
  );
}

/** Operand (or register, or label) at a position of a source line */
export function operandAt(document: vscode.TextDocument, position: vscode.Position): vscode.Range | undefined {
  const text = document.lineAt(position.line).text;
  const at = (re: RegExp) => {
    for (const m of text.matchAll(re)) {
      if (m.index! <= position.character && position.character < m.index! + m[0].length) { return new vscode.Range(position.line, m.index!, position.line, m.index! + m[0].length); }
    }
    return undefined;
  };
  const comment = text.search(/;(?!>JS)/);
  if (comment >= 0 && position.character >= comment) { return undefined; }
  // the mouse is on a parenthesis or on the displacement: the whole operand. On a register: this register only
  const register = at(/(?<![\w.$])(d[0-7]|a[0-7]|sp|pc|sr)(\.[bwl])?(?![\w])/gi);
  if (register) { return register; }
  return at(/#?-?[\w.$@+-]*\([^()]*\)(\.[bwl])?/gi) ?? at(/#?[$%]?[\w.@]+/g);
}

class M68kConfigurationProvider implements vscode.DebugConfigurationProvider {
  resolveDebugConfiguration(_folder: WorkspaceFolder | undefined, config: DebugConfiguration): ProviderResult<DebugConfiguration> {
    // F5 without launch.json
    if (!config.type && !config.request && !config.name) {
      const editor = vscode.window.activeTextEditor;
      if (editor && /\.(s|asm|x68|i|js)$/i.test(editor.document.fileName)) {
        Object.assign(config, { type: 'm68k', name: 'Debug current M68K file', request: 'launch', program: '${file}', stopOnEntry: false });
      }
    }
    if (!config.program) {
      return vscode.window.showInformationMessage('Open the source file of the FX to debug').then(_ => undefined);
    }
    return config;
  }
}
