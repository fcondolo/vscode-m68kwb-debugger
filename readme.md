# M68KWB Debug

Debugger for M68KWB, the Amiga and Atari ST development environment that mixes 68000 assembly and JavaScript.
The program runs in M68KWB, in a Live Preview panel or in a browser. The debugger is Visual Studio Code.

## Requirements
- The Live Preview extension (ms-vscode.live-server), or any local web server and a browser
- `VSCODE_CONFIG.AUTO_CONNECT` set to `true` in `config.js` of M68KWB

## Create an FX
**File > New File... > New FX**, or **M68KWB: New FX...** in the command palette (F1), or right click on a folder in the Explorer. Four questions:
1. The name of the FX.
2. The platform and the contents: an empty project, or a sample screen (Amiga with a basic copper list, the same with a moving hardware sprite, Atari ST or STE in 320x200, 1 pixel at the center).
3. The language: assembly, assembly and JavaScript, or JavaScript.
4. A summary. Enter creates the FX. Before that, you can change anything: folder, bitplanes, double buffer, start paused, constants for `IFD`, and the options of `config.js`.

It creates the source files in `fx/<name>`, and declares the FX in `user_fx.js`. The options of `config.js` that you change are written in the field `config` of this declaration, so the other FX are not affected.

## Start
1. Open the `.asm` or `.js` file of an FX that is declared in `user_fx.js`.
2. Press F5, or the Debug button at the top right of the editor.
3. Open `index.html` with Live Preview, if it isn't open already.

A `launch.json` is not needed. If you want one:

```json
{ "type": "m68k", "request": "launch", "name": "M68KWB", "program": "${file}", "stopOnEntry": false }
```

## Look at the program
- **M68K Registers** and **M68K Memory** are always visible in the Run and Debug side bar. What has changed since the previous stop is highlighted. Click a value to change it, press Enter to validate. Drag their title to make them larger, or to move them to the bottom panel or to the other side bar: Visual Studio Code remembers it.
- The values used by the current instruction are displayed at the end of its line.
- Put the mouse over a register, an operand such as `4(a0,d1.w)`, or a label.
- **Call Stack** shows the routines being executed (from the return addresses on the stack), then the last branches.
- **Disassembly** (right click in the editor, Open Disassembly View) shows opcodes and cycles.

## Expressions
In Watch, in the Debug Console, in the Memory panel, and in the conditions of breakpoints:

| Expression | Meaning |
| --- | --- |
| `d0` `d0.w` `sr` | register |
| `(a0)` `4(a0,d1.w).l` | memory |
| `counter` `table+4.w` | memory at a label |
| `#table` | address of a label |
| `[#table+d0*2].w` | memory at a computed address |
| `$dff180.w` | memory at a fixed address |
| `d0.w > 10 && counter == 3` | comparison |
| `d0 = $1234` `counter = d0+1` | change a value (Debug Console) |

Values are signed when they are compared.

## Breakpoints
- With a condition (`d0.w == 3`), a hit count (`5`, `> 5`, `== 5`, `% 5`), or a message instead of a stop (`d0 is {d0.w}`): right click on the breakpoint.
- On a routine: + in the Breakpoints view, then the name of the label.
- When memory changes: right click on a variable, Break on Value Change.
- On an address: in the disassembly view.

- When a register changes: right click on it in Variables, Break on Value Change. A condition works too, such as `d3 == 0`.
- When memory is read: + in the Breakpoints view, Data Breakpoint, then the address and Read or Read/Write. The writes of the blitter are seen too.

## Debug the JavaScript
Set a breakpoint in the `.js` file of the FX, or start the debugger from this file. Then:
- Step Into goes from the JavaScript to the assembly that it calls with `invoke68K`, and comes back after the last `rts`. Step Over executes the whole call, Step Out finishes the function.
- **Local**, in the Variables view, has the variables of the function and `this`. Their values can be changed. Watch, the Debug Console, hovers, and the conditions and messages of breakpoints accept any JavaScript expression in a `.js` file. `d0` and the other registers work too.
- When the program is stopped in assembly, **Call Stack** shows the JavaScript that called it: click on a function to see its variables.
- `breakpoint("message")` in the JavaScript stops there.

The first breakpoint of the `.js` file asks to restart the session (Ctrl+Shift+F5), because M68KWB has to load the file differently. Without any breakpoint in the `.js` file, the JavaScript runs at full speed. The program can't stop in a callback (`forEach`), a constructor, or an `async` function: they run as a whole, without stopping.

This needs a version of M68KWB that has `src/core/JSTracer.js`.

## Lock registers, protect memory
The program stops on the instruction that breaks a rule, and Continue goes on. This needs a version of M68KWB that has `src/core/DebugChecks.js`.

**M68K Checks**, in the Run and Debug side bar, lists what is locked and protected, by you or by the program with `lock()`, `limitRead()`, `protect()`... The cross removes a line, until the program sets it again.

| To | From the interface | In the Debug Console |
| --- | --- | --- |
| Lock a register, or a part of it | Click its name in M68K Registers | `lock d3.w my counter` |
| Lock it until the end of the current routine | same, "until return" | `lock d3 return` |
| Keep an address register in a buffer | same, "Keep in buffer" | `keep a0 in buffer` or `keep a0 start end` |
| Protect memory | The form of M68K Checks, or right click in the editor, M68KWB | `protect table`, `protect 4(a0) 32 all my reason` |
| Find who changed a value: goes back to that instruction | Right click, Go Back to Last Change | `back d3`, `back table+2` |
| Remove | The cross in M68K Checks | `unlock d3`, `free a0`, `unprotect table`, or `all` |

- Without a size, `protect table` goes up to the next label. The memory that you protect stays protected when you restart. The locks don't, because they depend on where the program is.
- Memory is protected against writes. Add `read` or `all` to protect it against reads.
- In an interrupt, the locks of the main program are not checked, but the register must have its value back at the RTE.
- The four check boxes of the Breakpoints view disable a kind of check without removing anything.
- `js` executes JavaScript in the page: `js d3.w + 1`. `checks` lists everything, `help` lists the commands.

**Hardware**, in the Variables view, shows the registers of the machine by group, with their meaning, and the copper list.

## Profile a frame
Start an FX, then click the dial of the debug toolbar, or run **M68KWB: Profile Frames**. The panel **M68K Profiler** records 50 frames and shows the longest one. Click a bar at the top to see another frame. The red line is the end of a frame at 50 Hz.

- **Timeline**: each routine when it is called, with the raster lines above. Wheel to zoom, drag to move, double-click to see the whole frame, click a routine to open its source.
- **Routines**: own cycles (without the routines that it calls) and total. A routine is what BSR or JSR calls, or an interrupt.
- **Labels**: the code between a label and the next one, also when nothing calls it.
- **Source lines**: the most expensive lines. The cycles are also displayed at the end of each line in the editor, until the file is changed.

Limits: only the cycles of the 68000 are counted, not the time taken by the display or the blitter, nor the JavaScript. Atari HBL and timer B interrupts are counted, but drawn after the main code instead of at their raster line.

## Run
- Step Over runs the whole routine, Step Into goes inside, Step Out goes back to the caller.
- **Step Back** undoes the last instruction, memory included. **Reverse** goes back to the previous breakpoint. In the past, the step and continue buttons replay up to the present. The length of the history is `time_machine`, in `config.js`. The blitter and the hardware registers are not undone.
- Jump to Cursor (right click in the editor) changes the next instruction to execute.
- Restart reloads the page, with the files as they are now.

## With an AI assistant
When the MCP server of M68KWB runs (see `mcp/README.md` in M68KWB), the assistant uses the page that you are debugging. The editor, the registers and the memory follow what it executes, and your breakpoints stop it too. When it starts an FX again, the debug session goes on with the new files.

## Build
```
npm ci
npm run build
npx vsce package
```
