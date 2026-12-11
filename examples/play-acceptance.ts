import assert from 'node:assert/strict';
import { buildGuide } from '../src/reader/navigation.js';
import { scanVolume } from '../src/booklet.js';
import { scanFilm } from '../src/catalog/film.js';
import { filmMerkleRoot } from '../src/catalog/film-tree.js';
import { issuePlayProof, reopenPlayProof } from '../src/receipt/play-proof.js';
import { filmedCollection, brokenClipFilm, filmClips } from '../tests/collection.js';
import type { Parcel } from '../src/catalog/stock.js';

// 验收背景：一部目录完好、中段（第二帧）损坏的合成短片，两个值守站点共用同一张纸本馆签。
const built=filmedCollection();
const damagedParcels:Parcel[]=[built.parcels[0]!,brokenClipFilm(built.parcels[1]!,built.mediaKey)];
const guide=buildGuide(built.edition,damagedParcels);

// 值守台先确认：章节仍可正常阅读，但影像条目标记为损坏
assert.deepEqual(guide.outcome.route.map(stop=>stop.status),['chapter-only','chapter-only']);
const mediaEntry=scanVolume(damagedParcels[1]!.bytes).entries.find(x=>x.key===built.mediaKey)!;
const damagedFilm=damagedParcels[1]!.bytes.subarray(mediaEntry.offset,mediaEntry.offset+mediaEntry.size);
assert.deepEqual(scanFilm(damagedFilm).frames.map(f=>f.state),['ready','damaged','ready']);
// 默克尔根只绑定目录，损坏后根不变，纸本馆签继续有效
assert.equal(filmMerkleRoot(damagedFilm),built.root);

const request=(marker:string, observer:string, from:number, until:number, parcels=damagedParcels)=>
  issuePlayProof({guide,marker,volume:built.mediaVolume,key:built.mediaKey,from,until,observer,parcels});

// 站点甲：只借单个完好区间（首帧 0-200）→ 成功播放
const stationA=reopenPlayProof(request('old-lane','desk-a',0,200));
assert.equal(stationA.status,'played');
assert.deepEqual(stationA.frames.map(f=>[f.index,f.played]),[[0,true]]);

// 站点乙：承诺观看横跨坏段（250-700，覆盖坏帧 1 与好帧 2）→ 等待补拍，章节可读
const stationB=reopenPlayProof(request('old-market','desk-b',250,700));
assert.equal(stationB.status,'pending-reshoot');
assert.deepEqual(stationB.frames.map(f=>[f.index,f.state,f.played]),
  [[1,'damaged',false],[2,'ready',true]]);
assert.ok(stationB.chapterBytes>0);

// 另有只落在时间空白上的安排（200-240 无任何帧）→ 仅可阅读
const reading=reopenPlayProof(request('old-lane','desk-c',100,240));
assert.equal(reading.status,'chapter-only');
assert.deepEqual(reading.gaps,[{from:200,until:240}]);

// 异地收件台：没有完整原卷，只拿到凭据本身即可分别复算三种结论
for (const proof of [stationA,stationB,reading]) {
  assert.equal(proof.revision,built.edition.revision);
}
assert.equal(reopenPlayProof(request('old-lane','desk-a',0,200)).status,'played');
assert.equal(reopenPlayProof(request('old-market','desk-b',250,700)).status,'pending-reshoot');

// 短区间凭据只携带证明播放所需的完整片段，区间外影像不进入凭据
const short=request('old-lane','desk-a',0,100);
const wide=request('old-lane','desk-a',0,700);
assert.ok(short.length<wide.length);
assert.equal(short.includes(filmClips[2]!.bytes),false);
const shortReopened=reopenPlayProof(short);
assert.equal(shortReopened.mediaBytes,filmClips[0]!.bytes.length);

// 坏段补齐后可安排新的成功播放；旧凭据保留且仍只反映旧到访的可访问范围
const oldProof=request('old-market','desk-b',250,700);
const repairedGuide=buildGuide(built.edition,built.parcels);
const reissued=reopenPlayProof(issuePlayProof({guide:repairedGuide,marker:'old-market',
  volume:built.mediaVolume,key:built.mediaKey,from:250,until:700,observer:'desk-b',parcels:built.parcels}));
assert.equal(reissued.status,'played');
assert.equal(reopenPlayProof(oldProof).status,'pending-reshoot');
assert.equal(reopenPlayProof(oldProof).frames[0]?.state,'damaged');

console.log(JSON.stringify({
  catalogRoot:built.root,
  stationA:{status:stationA.status,mediaBytes:stationA.mediaBytes,window:stationA.window},
  stationB:{status:stationB.status,damaged:stationB.frames.filter(f=>!f.played).length,
    chapterBytes:stationB.chapterBytes,window:stationB.window},
  readingOnly:{status:reading.status,gaps:reading.gaps},
  proofSizes:{short:short.length,wide:wide.length},
  afterRepair:reissued.status,
  oldVisitPreserved:reopenPlayProof(oldProof).status,
},null,2));
