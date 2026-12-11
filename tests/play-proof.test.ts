import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { buildGuide } from '../src/reader/navigation.js';
import { filmMerkleRoot, frameInclusionProof, verifyInclusion, TREE_LEAVES } from '../src/catalog/film-tree.js';
import { scanFilm } from '../src/catalog/film.js';
import { scanVolume } from '../src/booklet.js';
import { issuePlayProof, reopenPlayProof } from '../src/receipt/play-proof.js';
import { filmedCollection, brokenClipFilm, filmClips } from './collection.js';
import type { Parcel } from '../src/catalog/stock.js';

function setup() {
  const built=filmedCollection();
  const damaged:Parcel[]=[built.parcels[0]!,brokenClipFilm(built.parcels[1]!,built.mediaKey)];
  const guide=buildGuide(built.edition,damaged);
  return {...built,damaged,guide};
}

function issue(env:ReturnType<typeof setup>, from:number, until:number, parcels=env.damaged) {
  return issuePlayProof({guide:env.guide,marker:'old-lane',volume:env.mediaVolume,key:env.mediaKey,
    from,until,observer:'desk-a',parcels});
}

function filmSlice(volume:Buffer, key:number) {
  const entry=scanVolume(volume).entries.find(x=>x.key===key)!;
  return volume.subarray(entry.offset,entry.offset+entry.size);
}

test('帧级默克尔根只绑定影像目录，损坏中段不改变树根',()=>{
  const env=setup();
  const healthyRoot=filmMerkleRoot(env.filmBytes);
  const damagedFilm=filmSlice(env.damaged[1]!.bytes,env.mediaKey);
  assert.equal(filmMerkleRoot(damagedFilm),healthyRoot);
  assert.deepEqual(scanFilm(damagedFilm).frames.map(x=>x.state),['ready','damaged','ready']);
  const opened=scanFilm(env.filmBytes);
  for (const [index] of opened.frames.entries()) {
    assert.equal(verifyInclusion(healthyRoot,frameInclusionProof(env.filmBytes,index)),true);
  }
  assert.equal(TREE_LEAVES,128);
  assert.throws(()=>frameInclusionProof(env.filmBytes,TREE_LEAVES),/帧号无效/);
  const tampered=frameInclusionProof(env.filmBytes,0);
  tampered.siblings[0]![0]!^=1;
  assert.equal(verifyInclusion(healthyRoot,tampered),false);
});

test('落在单个完好区间的时段出具成功播放证明，且只携带该帧字节',()=>{
  const env=setup();
  const reopened=reopenPlayProof(issue(env,0,200));
  assert.equal(reopened.status,'played');
  assert.deepEqual(reopened.frames.map(x=>[x.index,x.played]),[[0,true]]);
  assert.equal(reopened.gaps.length,0);
  assert.equal(reopened.mediaBytes,filmClips[0]!.bytes.length);
  const proof=issue(env,0,200);
  assert.equal(proof.includes(filmClips[1]!.bytes),false);
  assert.equal(proof.includes(filmClips[2]!.bytes),false);
});

test('跨坏段的时段在章节仍可读时验为等待补拍，并保留可读章节',()=>{
  const env=setup();
  const reopened=reopenPlayProof(issue(env,250,700));
  assert.equal(reopened.status,'pending-reshoot');
  assert.deepEqual(reopened.frames.map(x=>[x.index,x.state,x.played]),[
    [1,'damaged',false],[2,'ready',true],
  ]);
  assert.notEqual(reopened.frames[0]?.actualDigest,null);
  assert.equal(reopened.mediaBytes,filmClips[2]!.bytes.length);
  assert.ok(reopened.chapterBytes>0);
});

test('只覆盖时间空白、没有目录帧损坏的窗口仅可阅读',()=>{
  const env=setup();
  // 100-240 只与完好首帧相交，200-240 是目录中无片段的空白，帧未损坏
  const gapResult=reopenPlayProof(issue(env,100,240));
  assert.equal(gapResult.status,'chapter-only');
  assert.deepEqual(gapResult.gaps,[{from:200,until:240}]);
  assert.equal(gapResult.mediaBytes,filmClips[0]!.bytes.length);
  // 同时碰到空白与损坏帧时仍判等待补拍
  assert.equal(reopenPlayProof(issue(env,180,300)).status,'pending-reshoot');
});

test('同一纸本馆签下两个站点分别得到独立结论',()=>{
  const env=setup();
  const lane=reopenPlayProof(issue(env,0,200));
  const market=reopenPlayProof(issuePlayProof({guide:env.guide,marker:'old-market',
    volume:env.mediaVolume,key:env.mediaKey,from:250,until:700,observer:'desk-b',parcels:env.damaged}));
  assert.equal(lane.status,'played');
  assert.equal(market.status,'pending-reshoot');
  assert.equal(lane.revision,market.revision);
  assert.equal(lane.marker,'old-lane');
  assert.equal(market.marker,'old-market');
});

test('坏段补齐后可再安排成功播放，旧凭据仍只反映旧时刻范围',()=>{
  const env=setup();
  const old=reopenPlayProof(issue(env,250,700));
  assert.equal(old.status,'pending-reshoot');
  const repairedGuide=buildGuide(env.edition,env.parcels);
  const fresh=reopenPlayProof(issuePlayProof({guide:repairedGuide,marker:'old-lane',
    volume:env.mediaVolume,key:env.mediaKey,from:250,until:700,observer:'desk-a',parcels:env.parcels}));
  assert.equal(fresh.status,'played');
  const oldAgain=reopenPlayProof(issue(env,250,700));
  assert.equal(oldAgain.status,'pending-reshoot');
  assert.equal(oldAgain.frames[0]?.state,'damaged');
  assert.notEqual(fresh.fingerprint,old.fingerprint);
});

test('扩大时间区间才会增加封装字节，区间外影像不进短凭据',()=>{
  const env=setup();
  const short=issue(env,0,100);
  const wide=issue(env,0,700);
  assert.ok(wide.length>short.length);
  const reopened=reopenPlayProof(short);
  assert.equal(reopened.mediaBytes,filmClips[0]!.bytes.length);
  assert.deepEqual(reopened.frames.map(x=>x.index),[0]);
  assert.equal(short.includes(filmClips[2]!.bytes),false);
});

test('没有可读章节时拒绝出具任何播放凭据',()=>{
  const env=setup();
  const bytes=Buffer.from(env.parcels[0]!.bytes);
  const entry=scanVolume(bytes).entries.find(x=>x.kind==='chapter')!;
  bytes[entry.offset]^=0x77;
  const brokenChapter:Parcel[]=[{...env.parcels[0]!,bytes},env.damaged[1]!];
  const guide=buildGuide(env.edition,brokenChapter);
  assert.throws(()=>issuePlayProof({guide,marker:'old-lane',volume:env.mediaVolume,key:env.mediaKey,
    from:0,until:200,observer:'desk-a',parcels:brokenChapter}),/没有可读章节/);
});

test('篡改播放凭据后异地台复算失败',()=>{
  const env=setup();
  const proof=issue(env,0,200);
  const pos=proof.indexOf(filmClips[0]!.bytes);
  proof[pos]!^=0x01;
  assert.throws(()=>reopenPlayProof(proof),/整体摘要|帧摘要/);
  const intact=issue(env,250,700);
  assert.throws(()=>reopenPlayProof(intact.subarray(0,-40)),/格式或长度|截断|整体摘要/);
  // 改坏损坏帧的实际摘要后重算外层摘要：外壳通过，内部复算仍须揭穿
  const tampered=Buffer.from(intact);
  // 实际摘要是 32 字节原始哈希，位于某个帧块内，跳过 JSON 区定位最后一个哈希片段
  const jsonEnd=12+intact.readUInt32BE(4);
  const target=jsonEnd+267+4; // 首个帧块头之后、payload 之首
  tampered[target]=(tampered[target]!^0x01);
  const body=tampered.subarray(0,-32);
  const rehashed=Buffer.concat([body,createHash('sha256').update(body).digest()]);
  assert.throws(()=>reopenPlayProof(rehashed),/编号不能复算/);
});

test('窗口与任何登记帧都不相交时不能出证',()=>{
  const env=setup();
  assert.throws(()=>issue(env,210,240),/不相交/);
  assert.throws(()=>issue(env,700,701),/不相交/);
});

test('未登记帧级根的影像条目不能出证',()=>{
  const built=filmedCollection();
  const stripped=JSON.parse(JSON.stringify(built.edition));
  delete stripped.starts[0].supporting[1].root;
  const guide=buildGuide(stripped,built.parcels);
  assert.throws(()=>issuePlayProof({guide,marker:'old-lane',volume:built.mediaVolume,key:built.mediaKey,
    from:0,until:200,observer:'desk-a',parcels:built.parcels}),/默克尔根/);
});
