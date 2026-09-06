import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// The static files the client ships are the one part of it no gate reads. tsc
// resolves the TypeScript graph and Vite resolves the runtime one, and an SVG
// that is copied verbatim from public/ is invisible to both: it is not
// imported, not parsed and not typechecked. A malformed one bundles cleanly,
// is served with a 200, and shows the browser's broken-image glyph — which is
// how one reached a screen after passing every gate this repository has.
//
// So these cases read the files as a browser does: as XML, which is strict
// where HTML is forgiving. They assert the rules that can actually be broken
// by hand-editing, and nothing about how the images look — that is a human's
// to judge, and no assertion here pretends otherwise.
const assets = join(import.meta.dirname, '..', 'packages', 'client', 'public', 'game');

// XML forbids `--` anywhere inside a comment, including in prose. It is not a
// nicety: the parser reads the first one it meets as the start of the closing
// delimiter, so the comment ends early and whatever follows is parsed as
// markup. A CSS custom property written out in a comment — `--enemy` — is the
// natural way to trip it, since the palette is full of them.
function commentBodies(source: string): string[] {
  const bodies: string[] = [];
  let cursor = 0;

  for (;;) {
    const open = source.indexOf('<!--', cursor);
    if (open === -1) {
      return bodies;
    }

    const close = source.indexOf('-->', open + 4);
    expect(close, `an unterminated comment at index ${open}`).not.toBe(-1);

    bodies.push(source.slice(open + 4, close));
    cursor = close + 3;
  }
}

describe("the client's static game assets", () => {
  it('ships a default drawing for every kind of thing a room can hold', async () => {
    const files = await readdir(assets);
    // Named exactly rather than counted, so a file added here has to be
    // declared a fallback on purpose: these are what a room panel draws when a
    // definition carries no image of its own, and an asset that arrives without
    // anything falling back to it is one nothing renders.
    expect(files.filter((file) => file.endsWith('.svg')).sort()).toEqual([
      'enemy.svg',
      'item.svg',
      'npc.svg',
    ]);
  });

  it('holds no double hyphen inside a comment, which would end it early', async () => {
    for (const file of await readdir(assets)) {
      const source = await readFile(join(assets, file), 'utf8');

      for (const body of commentBodies(source)) {
        expect(body.includes('--'), `${file} has a '--' inside a comment`).toBe(false);
      }
    }
  });

  it('opens and closes a single svg root', async () => {
    for (const file of await readdir(assets)) {
      const source = (await readFile(join(assets, file), 'utf8')).trim();

      expect(source.startsWith('<svg'), `${file} does not open with <svg`).toBe(true);
      expect(source.endsWith('</svg>'), `${file} does not close its root`).toBe(true);
      // One root and no stray second one: a comment that ended early can leave
      // what followed it parsed as markup, which is what this would catch.
      expect(source.split('<svg').length - 1, `${file} has more than one <svg`).toBe(1);
    }
  });

  it('gives every element an explicit close', async () => {
    for (const file of await readdir(assets)) {
      const source = await readFile(join(assets, file), 'utf8');

      // Comments carry prose with angle brackets in it, so they come out
      // before the tags are counted — otherwise this measures the sentence
      // rather than the drawing.
      let markup = source;
      for (const body of commentBodies(source)) {
        markup = markup.replace(`<!--${body}-->`, '');
      }

      const opened = (markup.match(/<[a-zA-Z]/g) ?? []).length;
      const closed = (markup.match(/\/>/g) ?? []).length + (markup.match(/<\//g) ?? []).length;
      expect(closed, `${file} leaves an element unclosed`).toBe(opened);
    }
  });
});
