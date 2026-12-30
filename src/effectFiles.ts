/*
 * Files of a new effect, its declaration in user_fx.js, and the options of config.js.
 * Nothing here depends on Visual Studio Code.
 */

export type Platform = 'OCS' | 'ST' | 'STE';
export type Kind = 'asm' | 'both' | 'js';

export interface Effect {
  name: string;
  platform: Platform;
  kind: Kind;
  /** true: a screen with something in it. false: empty routines */
  sample: boolean;
  /** Amiga sample only: with a hardware sprite that moves */
  sprite: boolean;
  /** relative to the folder of index.html */
  folder: string;
  bitplanes: number;
  height: number;
  double: boolean;
  startPaused: boolean;
  clickToStart: boolean;
  hasAudio: boolean;
  zoom?: number;
  /** constants defined when the effect is assembled */
  defines: Array<{ name: string; value: string }>;
  /** values that differ from config.js, as JavaScript source: { ASSEMBLER_CONFIG: { allow_ds_0: 'true' } } */
  config: { [section: string]: { [option: string]: string } };
}

export interface Option { section: string; name: string; value: string; comment: string }

const NUMBER = /^(0x[\da-f]+|\d+)(\s*[*+]\s*(0x[\da-f]+|\d+))*$/i;
export const isNumber = (text: string) => NUMBER.test(text);

/** "Copper Jelly!" becomes "Copper_Jelly": name of the files, and end of the name of the JavaScript class */
export function identifier(name: string): string {
  return name.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^A-Za-z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'effect';
}

/** Booleans and numbers of the sections of config.js, with the comments that explain them */
export function readConfig(text: string, sections: string[]): Option[] {
  const options: Option[] = [];
  let section: string | undefined, depth = 0, comments: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const start = line.match(/^\s*(?:const|let|var)\s+(\w+)\s*=\s*\{/);
    if (start) { section = sections.includes(start[1]) ? start[1] : undefined; depth = 1; comments = []; continue; }
    if (!section) { continue; }
    const comment = line.match(/^\s*\/\/\s*(.*)$/);
    if (comment) {
      if (/^-{5,}/.test(comment[1])) { comments = []; } else { comments.push(comment[1].trim()); }
      continue;
    }
    const [code, ...after] = line.split('//');
    const option = depth === 1 && code.match(/^\s*(\w+)\s*:\s*([^,]+?)\s*,?\s*$/);
    if (option && (/^(true|false)$/.test(option[2]) || isNumber(option[2]))) {
      options.push({ section, name: option[1], value: option[2], comment: [...comments, after.join('//').trim()].filter(c => c).join(' ') });
    }
    comments = [];
    depth += (code.match(/[{[]/g) ?? []).length - (code.match(/[}\]]/g) ?? []).length;
    if (depth <= 0) { section = undefined; }
  }
  return options;
}

/** Names already used in user_fx.js */
export function effectNames(userFx: string): string[] {
  return [...userFx.matchAll(/^[^/\n]*?\b(?:fxName|classname)\s*:\s*(["'`])(.*?)\1/gm)].map(m => m[2]);
}

/** Where to add an effect in user_fx.js: at the end of the list. Text to insert at each position */
export function insertEffect(userFx: string, declaration: string): Array<{ offset: number; text: string }> {
  const start = userFx.match(/\buser_fx\s*=\s*\[/);
  if (!start) { throw new Error('The list "user_fx = [" was not found in user_fx.js'); }
  let i = start.index! + start[0].length, depth = 1, last = i;
  while (i < userFx.length) {
    const c = userFx[i];
    if (userFx.startsWith('//', i)) { i = userFx.indexOf('\n', i); if (i < 0) { break; } continue; }
    if (userFx.startsWith('/*', i)) { i = userFx.indexOf('*/', i); if (i < 0) { break; } i += 2; continue; }
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < userFx.length && userFx[i] !== c; i++) { if (userFx[i] === '\\') { i++; } }
    } else if (/[[{(]/.test(c)) { depth++; } else if (/[\]})]/.test(c) && --depth === 0) {
      const end = userFx.substring(0, i).replace(/[ \t]+$/, '').length; // before the ], and its indentation
      const newLine = userFx[end - 1] === '\n' ? '' : '\n';
      const edits = [{ offset: end, text: newLine + declaration + '\n' }];
      if (!/[,[]/.test(userFx[last - 1])) { edits.unshift({ offset: last, text: ',' }); }
      return edits;
    }
    i++;
    if (/\S/.test(c)) { last = i; }
  }
  throw new Error('The end of the list user_fx was not found in user_fx.js');
}

/** Declaration for user_fx.js */
export function declaration(e: Effect): string {
  const file = identifier(e.name), q = JSON.stringify;
  const fields: string[][] = [['fxName', q(e.name)], ['platform', q(e.platform)], ['rootPath', q(e.folder)]];
  if (e.kind !== 'asm') { fields.push(['classname', q('FX_' + file)], ['js', q(`${e.folder}/${file}.js`)]); }
  if (e.kind !== 'js') { fields.push(['source', q(file + '.asm')]); }
  if (e.kind === 'asm') { fields.push(['asmInit', q('init')], ['asmUpdate', q('update')]); }
  for (const option of ['startPaused', 'clickToStart', 'hasAudio'] as const) { if (e[option]) { fields.push([option, 'true']); } }
  if (e.zoom) { fields.push(['zoom', String(e.zoom)]); }

  const sections: string[] = [];
  for (const [section, options] of Object.entries(e.config)) {
    const values = Object.entries(options).filter(([name]) => name !== 'watchdog_maxInstr').map(([name, value]) => `${name}: ${value}`);
    if (options.watchdog_maxInstr) { fields.push(['watchdog', options.watchdog_maxInstr]); }
    if (section === 'ASSEMBLER_CONFIG' && e.defines.length) { values.push(defines(e)); }
    if (values.length) { sections.push(`${section}: { ${values.join(', ')} }`); }
  }
  if (e.defines.length && !e.config.ASSEMBLER_CONFIG) { sections.push(`ASSEMBLER_CONFIG: { ${defines(e)} }`); }
  if (sections.length) { fields.push(['config', '{\n            ' + sections.join(',\n            ') + '\n        }']); }
  return '    {\n' + fields.map(([name, value]) => '        ' + (name + ':').padEnd(12) + value).join(',\n') + '\n    },';
}

const defines = (e: Effect) => 'defines: [' + e.defines.map(d => `{ name: ${JSON.stringify(d.name)}, value: ${d.value} }`).join(', ') + ']';

/** Files to create, by name */
export function effectFiles(e: Effect): { [name: string]: string } {
  const file = identifier(e.name), files: { [name: string]: string } = {};
  if (e.kind !== 'js') { files[file + '.asm'] = !e.sample ? emptySource(e) : e.platform === 'OCS' ? amigaSource(e) : atariSource(e); }
  if (e.kind !== 'asm') { files[file + '.js'] = e.kind === 'js' ? jsSource(e) : jsWithAsm(e); }
  return files;
}

const PLATFORMS = { OCS: 'Amiga OCS', ST: 'Atari ST', STE: 'Atari STE' };

/** Background, first colour, then a gradient */
function palette(count: number): string[] {
  const colors = ['$012', '$fd8'];
  for (let i = 2; i < count; i++) {
    const t = i / (count - 1), part = (a: number, b: number) => Math.round(a + (b - a) * t).toString(16);
    colors.push('$' + part(2, 15) + part(4, 10) + part(8, 5));
  }
  // the Atari ST has 8 levels of each component
  return colors.slice(0, count);
}
const stColor = (color: string) => '$' + [...color.slice(1)].map(c => parseInt(c, 16) >> 1).join('');

const rows = (colors: string[]) => {
  const lines: string[] = [];
  for (let i = 0; i < colors.length; i += 8) { lines.push('    dc.w    ' + colors.slice(i, i + 8).join(',')); }
  return lines.join('\n');
};

const header = (e: Effect) => `; ${e.name.replace(/[\r\n]/g, ' ')} (${PLATFORMS[e.platform]})
; M68KWB calls "init" once, then "update" at every frame${e.kind === 'both' ? ': see the .js file' : ''}.
; Assembly and JavaScript can be mixed. For instance, to stop when a value is wrong, without the 2 spaces of "; > JS":
; > JS if (d0.w > 100) debug("too far")
`;

/** A ball, 16 pixels wide: 2 words for each line, one for each bit of the colour */
const BALL = [
  '$07e0,$0000', '$1ff8,$0000', '$3c3c,$03c0', '$7e0e,$0ff0', '$7f06,$1ff8', '$ff07,$1ff8', '$df03,$3ffc', '$ce03,$3ffc',
  '$c003,$3ffc', '$c003,$3ffc', '$e007,$1ff8', '$6006,$1ff8', '$700e,$0ff0', '$3c3c,$03c0', '$1ff8,$0000', '$07e0,$0000'
];
const hasSprite = (e: Effect) => e.sample && e.sprite && e.platform === 'OCS';

const swap = (e: Effect) => e.double ? `    ; swap the screens: the one that was drawn during the previous frame is displayed
    move.l  backScreen,d0
    move.l  frontScreen,backScreen
    move.l  d0,frontScreen
    bsr     showScreen

` : '';

const update = (e: Effect) => e.double ? `${swap(e)}    move.l  backScreen,a0
    bsr     clearScreen
    move.l  backScreen,a0
    bsr     drawPixel
${hasSprite(e) ? '    bsr     moveSprite\n' : ''}    rts` : `${hasSprite(e) ? '    bsr     moveSprite\n' : ''}    ; draw here
    rts`;

const variables = (e: Effect) => `backScreen:  dc.l 0          ; screen to draw into
${e.double ? 'frontScreen: dc.l 0          ; screen that is displayed\n' : ''}`;

function emptySource(e: Effect): string {
  return `${header(e)}
init:
    rts

update:
    rts
`;
}

function amigaSource(e: Effect): string {
  const sprite = hasSprite(e);
  return `${header(e)}
SCREEN_H    EQU ${e.height}             ; 256 lines at most
BITPLANES   EQU ${e.bitplanes}
LINE_BYTES  EQU 320/8
BPL_BYTES   EQU LINE_BYTES*SCREEN_H
TOP         EQU $2c+(256-SCREEN_H)/2
BOTTOM      EQU (TOP+SCREEN_H)&$ff
${sprite ? 'LEFT        EQU $81             ; first pixel of the screen, in the coordinates of the sprites\nSPRITE_H    EQU 16\n' : ''}
init:
    lea     CUSTOM,a6
    lea     palette,a0
    lea     COLOR0(a6),a1
    moveq   #(1<<BITPLANES)-1,d0
.color:
    move.w  (a0)+,(a1)+
    dbf     d0,.color

    move.l  #screen1,backScreen
${e.double ? '    move.l  #screen2,frontScreen\n    move.l  #screen2,d0\n' : '    move.l  #screen1,d0\n'}    bsr     showScreen
${sprite ? `
    ; sprite 0 is the ball. The 7 others are empty, but they need an address too
    lea     copSprites,a0
    move.l  #ball,d0
    bsr     setPointer
    moveq   #7-1,d1
.sprite:
    move.l  #emptySprite,d0
    bsr     setPointer
    dbf     d1,.sprite
    bsr     moveSprite

` : ''}    move.l  #copperlist,COP1LCH(a6)
${sprite ? '    move.w  #$83e0,DMACON(a6)   ; bitplanes, copper, blitter, sprites' : '    move.w  #$83c0,DMACON(a6)   ; bitplanes, copper, blitter'}
${e.double ? '    rts' : '    move.l  backScreen,a0\n    bra     drawPixel'}

update:
    lea     CUSTOM,a6
${update(e)}

; 1 pixel at the center of the screen, in the first bitplane
; a0: screen
drawPixel:
    move.b  #$80,LINE_BYTES*(SCREEN_H/2)+160/8(a0)
    rts

${sprite ? `; Moves the ball, and changes its direction at the edges of the screen
moveSprite:
    move.w  ballX,d0
    add.w   speedX,d0
    move.w  d0,ballX
    ble.s   .turnX
    cmp.w   #320-16,d0
    blt.s   .xDone
.turnX:
    neg.w   speedX
.xDone:
    move.w  ballY,d1
    add.w   speedY,d1
    move.w  d1,ballY
    ble.s   .turnY
    cmp.w   #SCREEN_H-SPRITE_H,d1
    blt.s   .yDone
.turnY:
    neg.w   speedY
.yDone:

; The position is in the first 4 bytes of the sprite: first line, x/2, line after the last one, and the bits that are left
; d0: x, d1: y
    add.w   #LEFT,d0
    add.w   #TOP,d1
    move.w  d1,d2
    add.w   #SPRITE_H,d2
    lea     ball,a0
    move.b  d1,(a0)             ; first line, bits 0 to 7
    move.b  d2,2(a0)            ; line after the last one, bits 0 to 7
    move.w  d0,d3
    and.w   #1,d3               ; bit 0: bit 0 of x
    lsr.w   #1,d0
    move.b  d0,1(a0)            ; x, bits 1 to 8
    btst    #8,d2
    beq.s   .noStop8
    or.w    #2,d3               ; bit 1: bit 8 of the line after the last one
.noStop8:
    btst    #8,d1
    beq.s   .noStart8
    or.w    #4,d3               ; bit 2: bit 8 of the first line
.noStart8:
    move.b  d3,3(a0)
    rts

; Writes an address in 2 instructions of the copper list, and goes to the next 2
; d0: address, a0: instructions
setPointer:
    move.w  d0,6(a0)
    swap    d0
    move.w  d0,2(a0)
    addq.l  #8,a0
    rts

` : ''}; Writes the addresses of the bitplanes in the copper list
; d0: screen
showScreen:
    lea     copBitplanes,a0
    moveq   #BITPLANES-1,d1
.bitplane:
    move.w  d0,6(a0)
    swap    d0
    move.w  d0,2(a0)
    swap    d0
    add.l   #BPL_BYTES,d0
    addq.l  #8,a0
    dbf     d1,.bitplane
    rts

${e.double ? `; Clears a screen with the blitter
; a0: screen, a6: CUSTOM
clearScreen:
    moveq   #BITPLANES-1,d1
.bitplane:
    bsr.s   waitBlitter
    move.l  #$01000000,BLTCON0(a6)
    move.w  #0,BLTDMOD(a6)
    move.l  a0,BLTDPTH(a6)
    move.w  #((SCREEN_H&$3ff)<<6)+LINE_BYTES/2,BLTSIZE(a6)
    lea     BPL_BYTES(a0),a0
    dbf     d1,.bitplane

waitBlitter:
    btst    #6,DMACONR(a6)
.wait:
    btst    #6,DMACONR(a6)
    bne.s   .wait
    rts

` : ''}    section variables,data

${variables(e)}${sprite ? `ballX:       dc.w 40
ballY:       dc.w 20
speedX:      dc.w 2          ; pixels per frame
speedY:      dc.w 1
` : ''}
palette:
${rows(palette(1 << e.bitplanes))}

    ; the copper, the bitplanes${sprite ? ', the sprites' : ''} and the blitter need chip ram
    section copper,data_c

copperlist:
    dc.w    DIWSTRT,TOP*256+$81
    dc.w    DIWSTOP,BOTTOM*256+$c1
    dc.w    DDFSTRT,$38,DDFSTOP,$d0
    dc.w    BPLCON0,(BITPLANES<<12)+$200
    dc.w    BPLCON1,0,BPLCON2,${sprite ? '$24      ; sprites in front of the bitplanes' : '0'}
    dc.w    BPL1MOD,0,BPL2MOD,0
copBitplanes:
${Array.from({ length: e.bitplanes }, (_, i) => `    dc.w    BPL${i + 1}PTH,0,BPL${i + 1}PTL,0`).join('\n')}
${sprite ? `copSprites:                     ; the 8 addresses are needed at every frame
${Array.from({ length: 8 }, (_, i) => `    dc.w    SPR${i}PTH,0,SPR${i}PTL,0`).join('\n')}
    dc.w    COLOR17,$720,COLOR18,$e60,COLOR19,$fff  ; colours of the sprites 0 and 1${e.bitplanes === 5 ? ': the bitplanes use them too' : ''}
` : ''}    ; background: one colour at the top, then waits for a line and changes it
    dc.w    COLOR0,$012
    dc.w    (TOP+SCREEN_H/4)*256+1,$fffe,COLOR0,$124
    dc.w    (TOP+SCREEN_H/2)*256+1,$fffe,COLOR0,$236
    dc.w    (TOP+SCREEN_H*3/4)*256+1,$fffe,COLOR0,$348
    dc.w    $ffff,$fffe         ; end
${sprite ? `
; A sprite is 16 pixels wide: its position, 2 words for each line, then 0,0
; A pixel has 1 bit in each of the 2 words: 0 is transparent, 1 to 3 are COLOR17 to COLOR19
ball:
    dc.w    0,0                 ; position, written by moveSprite
${BALL.map(line => '    dc.w    ' + line).join('\n')}
emptySprite:
    dc.w    0,0
` : ''}
    section screens,bss_c

screen1:    ds.b BPL_BYTES*BITPLANES
${e.double ? 'screen2:    ds.b BPL_BYTES*BITPLANES\n' : ''}`;
}

function atariSource(e: Effect): string {
  const ste = e.platform === 'STE';
  return `${header(e)}
SCREEN_H     EQU 200
LINE_BYTES   EQU 160            ; 4 bitplanes, interleaved: 8 bytes are 16 pixels
SCREEN_BYTES EQU LINE_BYTES*SCREEN_H

init:
    lea     palette,a0
    lea     $ffff8240.w,a1
    moveq   #16-1,d0
.color:
    move.w  (a0)+,(a1)+
    dbf     d0,.color

    move.l  #screens+255,d0     ; the address of a screen is a multiple of 256
    clr.b   d0
    move.l  d0,backScreen
${e.double ? '    add.l   #SCREEN_BYTES,d0\n    move.l  d0,frontScreen\n    bra     showScreen' : '    bsr     showScreen\n    move.l  backScreen,a0\n    bra     drawPixel'}

update:
${update(e)}

; 1 pixel at the center of the screen, in the first bitplane
; a0: screen
drawPixel:
    move.w  #$8000,LINE_BYTES*(SCREEN_H/2)+160/2(a0)
    rts

; d0: screen
showScreen:
    move.l  d0,d1
    swap    d1
    move.b  d1,$ffff8201.w
    move.w  d0,d1
    lsr.w   #8,d1
    move.b  d1,$ffff8203.w
${ste ? '    move.b  d0,$ffff820d.w      ; low byte, on the STE only\n' : ''}    rts

${e.double ? `; a0: screen
clearScreen:
    lea     SCREEN_BYTES(a0),a0
    moveq   #0,d1
    moveq   #0,d2
    moveq   #0,d3
    moveq   #0,d4
    moveq   #0,d5
    moveq   #0,d6
    moveq   #0,d7
    move.l  d1,a1
    move.l  d1,a2
    move.l  d1,a3
    move.w  #SCREEN_H-1,d0
.line:
    movem.l d1-d7/a1-a3,-(a0)   ; 40 bytes
    movem.l d1-d7/a1-a3,-(a0)
    movem.l d1-d7/a1-a3,-(a0)
    movem.l d1-d7/a1-a3,-(a0)
    dbf     d0,.line
    rts

` : ''}    section variables,data

${variables(e)}
palette:
${rows(ste ? palette(16).map(steColor) : palette(16).map(stColor))}

    section screens,bss

screens:    ds.b SCREEN_BYTES${e.double ? '*2' : ''}+256
`;
}

/** On the STE, the lowest bit of each component is stored in bit 3 */
function steColor(color: string): string {
  return '$' + [...color.slice(1)].map(c => { const v = parseInt(c, 16); return ((v >> 1) | ((v & 1) << 3)).toString(16); }).join('');
}

const jsHeader = (e: Effect) => `// ${e.name.replace(/[\r\n]/g, ' ')} (${PLATFORMS[e.platform]})`;

const jsOptional = `
  // Called at every frame, after the image: draws with the canvas on top of it, in the coordinates of the screen
  FX_DrawDebug(_ctx) {
  }

  // Don't call assembly code from here: set a variable, and test it in FX_Update
  FX_OnKey(_keyCode) {
  }
}
`;

function jsWithAsm(e: Effect): string {
  return `${jsHeader(e)}
// The class has the name of the field "classname" in user_fx.js

class FX_${identifier(e.name)} {

  // Called once
  FX_Init() {
    invoke68K("init");
  }

  // Called at every frame
  FX_Update() {
    // JavaScript can read and write registers and memory:
    // regs.d[0] = 5;
    // const address = TOOLS.getLabelAdrs("init");
    // const word = MACHINE.getRAMValue(address, 2, false);
    invoke68K("update");
  }
${jsOptional}`;
}

function jsSource(e: Effect): string {
  if (!e.sample) {
    return `${jsHeader(e)}
// The class has the name of the field "classname" in user_fx.js

class FX_${identifier(e.name)} {

  // Called once
  FX_Init() {
  }

  // Called at every frame
  FX_Update() {
  }
${jsOptional}`;
  }
  const amiga = e.platform === 'OCS', height = amiga ? e.height : 200;
  const colors = (amiga ? palette(1 << e.bitplanes) : e.platform === 'STE' ? palette(16).map(steColor) : palette(16).map(stColor)).map(c => '0x' + c.slice(1));
  return `${jsHeader(e)}
// The class has the name of the field "classname" in user_fx.js

class FX_${identifier(e.name)} {

  // Called once
  FX_Init() {
    MACHINE.openGFX({ ${amiga ? `width: 320, height: ${height}, bplCount: ${e.bitplanes}, ` : ''}double: ${e.double} });
    const colors = [${colors.join(', ')}];
    colors.forEach((color, i) => MACHINE.setRAMValue(color, ${amiga ? '0xdff180' : '0xff8240'} + i * 2, 2));
${hasSprite(e) ? `
    // A sprite is 16 pixels wide: its position, 2 words for each line, then 0,0
    // A pixel has 1 bit in each of the 2 words: 0 is transparent, 1 to 3 are COLOR17 to COLOR19
    const ball = [
      0, 0, // position, written by moveSprite
${[0, 4, 8, 12].map(i => '      ' + BALL.slice(i, i + 4).join(', ').replace(/,\$/g, ', $').replace(/\$/g, '0x') + ',').join('\n')}
      0, 0
    ];
    this.ball = MACHINE.allocRAM(ball.length * 2, 2, "ball");
    ball.forEach((word, i) => MACHINE.setRAMValue(word, this.ball + i * 2, 2));
    [0x720, 0xe60, 0xfff].forEach((color, i) => MACHINE.setRAMValue(color, 0xdff1a2 + i * 2, 2));

    // The copper list needs the addresses of the 8 sprites. Sprite 0 is the ball, the 7 others are empty
    const empty = this.ball + ball.length * 2 - 4;
    for (let i = 0; i < 8; i++) {
      const address = i === 0 ? this.ball : empty, instructions = MACHINE.GFX.cpListSprtAdrs + i * 8;
      MACHINE.setRAMValue(address >>> 16, instructions + 2, 2);
      MACHINE.setRAMValue(address & 0xffff, instructions + 6, 2);
    }
    // Sprites in front of the bitplanes: BPLCON2 = 0x24, at the end of the copper list
    MACHINE.setRAMValue(0x01040024, MACHINE.GFX.endOfCopperlist, 4);
    MACHINE.setRAMValue(0xfffffffe, MACHINE.GFX.endOfCopperlist + 4, 4);
    MACHINE.setRAMValue(0x8020, 0xdff096, 2); // DMACON: sprites

    this.x = 40;
    this.y = 20;
    this.speedX = 2;
    this.speedY = 1;
    this.moveSprite();
` : ''}  }

  // Called at every frame
  FX_Update() {
    MACHINE.GFX.update(); // ${e.double ? 'swaps the screens' : 'addresses of the bitplanes'}
    MACHINE.GFX.cls();

    // 1 pixel at the center of the screen, with colour 1
    MACHINE.GFX.plot(160, ${height / 2}, 1);
${hasSprite(e) ? `
    this.moveSprite();
  }

  // Moves the ball, and changes its direction at the edges of the screen
  moveSprite() {
    this.x += this.speedX;
    this.y += this.speedY;
    if (this.x <= 0 || this.x >= 320 - 16) this.speedX = -this.speedX;
    if (this.y <= 0 || this.y >= ${height} - 16) this.speedY = -this.speedY;
    // The position is in the first 4 bytes of the sprite, in the coordinates of the beam
    const x = this.x + 0x81, start = this.y + ${0x2c + (256 - height) / 2}, stop = start + 16;
    MACHINE.setRAMValue(((start & 0xff) << 8) | (x >> 1), this.ball, 2);
    MACHINE.setRAMValue(((stop & 0xff) << 8) | ((start >> 8) << 2) | ((stop >> 8) << 1) | (x & 1), this.ball + 2, 2);
  }
` : '  }\n'}${jsOptional}`;
}
