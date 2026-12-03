// src/components/visualizer/nebbia/nebbiaStrokes.ts
// 中日文的笔顺：AnimCJK 的笔画中线（1024 方格、y 向下），构建时由 dev/nebbia/nebbiaStrokesPlugin.mjs 生成成产物根目录的
// nebbia-strokes.json，授权文本随附在 licenses/nebbia-strokes/。
// @note 数据是 Arphic Public License（AnimCJK 的 graphics 文本文件只给了 APL），随应用分发并附授权文本，但不进仓库：每次构建从钉死的 AnimCJK commit 下载生成。
// Reborn 的正式构建要求笔顺资源完整；运行时下载失败时退回字体骨架追踪。

import { createAuxiliaryLoader } from '../../../../../src/auxiliary';

export type NebbiaStrokeData = Record<string, [number, number][][]>;
declare const __NEBBIA_ASSET__: { file: string; sha256: string } | undefined;
declare const __NEBBIA_INLINE__: string | undefined;
const load = createAuxiliaryLoader<NebbiaStrokeData>(
  typeof __NEBBIA_ASSET__ === 'undefined' ? undefined : __NEBBIA_ASSET__,
  typeof __NEBBIA_INLINE__ === 'undefined' ? undefined : __NEBBIA_INLINE__,
  'nebbia',
);
let loaded: NebbiaStrokeData | null = null;

export async function loadNebbiaStrokes() {
  loaded ??= await load();
  return loaded;
}

/** 已经读到的一个字的笔画中线；没读到、没有这个字时 null。 */
export const getNebbiaStrokeMedians = (ch: string): [number, number][][] | null => loaded?.[ch] ?? null;
