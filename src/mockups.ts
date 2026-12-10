import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Browser } from 'playwright';
import type { DesignSystem } from './design.js';
import type { ProjectArtifacts } from './types.js';

export interface Mockups {
  /** Standing guide, for the hero of the guide page. 1600x1000. */
  book: string;
  /** Open spread from above, for the first email. 1600x1000. */
  spread: string;
  /** Guide on a tablet with a loose page, for the "download the guide" post. 1080x1350. */
  tablet: string;
}

const jpeg = async (file: string | undefined) => (file ? `data:image/jpeg;base64,${(await readFile(file)).toString('base64')}` : '');

/** Photographic-style mockups of the guide, built from the rendered pages in the client's palette. */
export async function renderMockups(browser: Browser, design: DesignSystem, artifacts: Pick<ProjectArtifacts, 'guidePages'>, directory: string): Promise<Mockups | undefined> {
  const pages = artifacts.guidePages ?? [];
  if (pages.length < 4) return undefined;
  const [cover, intro, left, right] = await Promise.all([jpeg(pages[0]), jpeg(pages[1]), jpeg(pages[2]), jpeg(pages[3])]);
  const outDir = path.join(directory, 'mockups');
  await mkdir(outDir, { recursive: true });
  const p = design.palette;
  const scenes: Record<keyof Mockups, { width: number; height: number; html: string }> = {
    book: { width: 1600, height: 1000, html: `
      <div style="position:absolute;inset:0;background:radial-gradient(120% 90% at 30% 20%,${p.paper} 0%,${p.paper2} 70%)"></div>
      <div style="position:absolute;left:0;right:0;bottom:0;height:300px;background:linear-gradient(color-mix(in srgb,${p.paper2} 88%,${p.ink}),color-mix(in srgb,${p.paper2} 82%,${p.ink}))"></div>
      <div style="position:absolute;left:50%;top:110px;transform:translateX(-50%);perspective:2200px">
        <div style="position:relative;width:500px;height:707px;transform-style:preserve-3d;transform:rotateY(-28deg) rotateX(4deg)">
          <div style="position:absolute;left:-40px;bottom:-60px;width:700px;height:90px;background:radial-gradient(closest-side,rgba(30,22,14,.42),transparent);filter:blur(10px)"></div>
          <div style="position:absolute;top:0;left:0;width:46px;height:100%;background:linear-gradient(90deg,color-mix(in srgb,${p.dark} 70%,#000),${p.dark});transform:rotateY(-90deg);transform-origin:left"></div>
          <div style="position:absolute;inset:0;background:url(${cover}) center/cover;border-radius:2px 6px 6px 2px;box-shadow:inset 6px 0 10px rgba(0,0,0,.35)"></div>
          <div style="position:absolute;inset:0;border-radius:2px 6px 6px 2px;background:linear-gradient(105deg,rgba(255,255,255,.18),rgba(255,255,255,0) 30%,rgba(0,0,0,.08))"></div>
        </div></div>` },
    spread: { width: 1600, height: 1000, html: `
      <div style="position:absolute;inset:0;background:linear-gradient(160deg,color-mix(in srgb,${p.dark} 82%,#fff),${p.dark})"></div>
      <div style="position:absolute;inset:0;perspective:2400px;display:grid;place-items:center">
        <div style="display:flex;transform:rotateX(38deg) rotateZ(-8deg) translateY(30px);box-shadow:0 60px 90px rgba(0,0,0,.55)">
          <div style="width:520px;height:735px;background:url(${left}) center/cover;position:relative;transform:rotateY(6deg);transform-origin:right"><div style="position:absolute;inset:0;background:linear-gradient(90deg,rgba(0,0,0,0) 80%,rgba(0,0,0,.22))"></div></div>
          <div style="width:520px;height:735px;background:url(${right}) center/cover;position:relative;transform:rotateY(-6deg);transform-origin:left"><div style="position:absolute;inset:0;background:linear-gradient(90deg,rgba(0,0,0,.25),rgba(0,0,0,0) 18%)"></div></div>
        </div></div>` },
    tablet: { width: 1080, height: 1350, html: `
      <div style="position:absolute;inset:0;background:radial-gradient(90% 70% at 50% 35%,${p.paper},${p.paper2})"></div>
      <div style="position:absolute;inset:0;perspective:2000px;display:grid;place-items:center">
        <div style="position:absolute;width:520px;height:735px;background:url(${intro}) center/cover;transform:translate(-210px,40px) rotate(-9deg);box-shadow:0 30px 60px rgba(40,30,20,.25)"></div>
        <div style="width:640px;height:880px;border-radius:44px;background:#141414;padding:26px;transform:rotateX(14deg) rotateY(-16deg) rotateZ(3deg);box-shadow:30px 60px 80px rgba(40,30,20,.35),inset 0 0 0 2px #2b2b2b">
          <div style="width:100%;height:100%;border-radius:22px;background:url(${cover}) center/cover;position:relative;overflow:hidden"><div style="position:absolute;inset:0;background:linear-gradient(120deg,rgba(255,255,255,.16),rgba(255,255,255,0) 40%)"></div></div>
        </div></div>` },
  };
  const result = {} as Mockups;
  for (const [name, scene] of Object.entries(scenes) as Array<[keyof Mockups, (typeof scenes)[keyof Mockups]]>) {
    const page = await browser.newPage({ viewport: { width: scene.width, height: scene.height }, deviceScaleFactor: 1 });
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0;width:${scene.width}px;height:${scene.height}px;overflow:hidden;position:relative">${scene.html}</body></html>`, { waitUntil: 'load' });
      const file = path.join(outDir, `guide-mockup-${name}.png`);
      await page.screenshot({ path: file });
      result[name] = file;
    } finally {
      await page.close();
    }
  }
  return result;
}
