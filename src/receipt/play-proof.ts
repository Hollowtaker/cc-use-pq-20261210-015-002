import { fingerprint, labelOf, type Edition } from '../edition/manifest.js';
import type { Guide } from '../reader/navigation.js';
import { scanFilm } from '../catalog/film.js';
import { frameInclusionProof, verifyInclusion, TREE_DEPTH } from '../catalog/film-tree.js';
import type { Parcel } from '../catalog/stock.js';
import { scanVolume } from '../booklet.js';

const TOKEN=Buffer.from('FPP1');
const HASH=32;
const EMPTY_ID='0'.repeat(64);
const BLOCK_HEAD=11+TREE_DEPTH*HASH+HASH; // 索引/时间/状态 11 字节 + 兄弟路径 + 预期摘要
const MAX_META=120_000;
const MAX_FRAMES=90;
const MAX_DURATION=8*60*1000;
const MAX_PAYLOAD=70_000;
const HEADER=12;
export const PLAY_CAP=MAX_META+MAX_PAYLOAD+HEADER+HASH;

export type PlayStatus='played'|'chapter-only'|'pending-reshoot';

interface PlayRequest {
  guide:Guide;
  marker:string;
  volume:string;
  key:number;
  from:number;
  until:number;
  observer:string;
  parcels:Parcel[];
}

interface WindowFrame {
  index:number;
  starts:number;
  ends:number;
  state:'ready'|'damaged'|'truncated';
}

interface Gap {
  from:number;
  until:number;
}

interface PlayMeta {
  id:string;
  edition:Edition;
  marker:string;
  volume:string;
  key:number;
  root:string;
  filmDigest:string;
  chapterDigest:string;
  observer:string;
  window:{from:number;until:number};
  frames:WindowFrame[];
  gaps:Gap[];
  status:PlayStatus;
}

class Slice {
  private at=0;
  constructor(private readonly value:Buffer) {}

  cut(size:number) {
    if (!Number.isInteger(size) || size<0 || size>this.value.length-this.at) {
      throw new RangeError('播放凭据在字节位置 '+this.at+' 截断');
    }
    const bytes=this.value.subarray(this.at,this.at+size);
    this.at+=size;
    return bytes;
  }

  word() {
    return this.cut(4).readUInt32BE();
  }

  done() {
    if (this.at!==this.value.length) {
      throw new RangeError('播放凭据包含未登记的额外字节');
    }
  }
}

function word(value:number) {
  const bytes=Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function checkWindow(from:number, until:number) {
  if (!Number.isInteger(from) || !Number.isInteger(until) || from<0 || from>=until || until>MAX_DURATION) {
    throw new RangeError('播放凭据的时间区间不合规');
  }
}

function overlaps(starts:number, ends:number, from:number, until:number) {
  return starts<until && ends>from;
}

// 仅时间轴相交的帧进入凭据；区间外的帧完全不参与，凭据体积不随其增长
function selectFrames(frames:ReturnType<typeof scanFilm>['frames'], from:number, until:number) {
  return frames
    .map((frame,index)=>({index,starts:frame.starts,ends:frame.ends,state:frame.state,
      bytes:frame.bytes,size:frame.size,offset:frame.offset}))
    .filter(frame=>overlaps(frame.starts,frame.ends,from,until));
}

function buildGaps(frames:WindowFrame[], from:number, until:number):Gap[] {
  const gaps:Gap[]=[];
  let cursor=from;
  for (const frame of frames) {
    if (frame.starts>cursor) {
      gaps.push({from:cursor,until:frame.starts});
    }
    cursor=Math.max(cursor,frame.ends);
  }
  if (cursor<until) {
    gaps.push({from:cursor,until});
  }
  return gaps;
}

function deriveStatus(frames:WindowFrame[], gaps:Gap[], from:number, until:number):PlayStatus {
  const coveredMs=frames.reduce((sum,frame)=>
    sum+Math.min(frame.ends,until)-Math.max(frame.starts,from),0);
  const gapMs=gaps.reduce((sum,gap)=>sum+(gap.until-gap.from),0);
  if (coveredMs+gapMs!==until-from) {
    throw new RangeError('播放窗口的时间覆盖无法闭合');
  }
  const hasDamage=frames.some(frame=>frame.state!=='ready');
  if (!hasDamage && gapMs===0) {
    return 'played';
  }
  // 目录声明过的帧损坏属于可补拍的缺片；纯时间空白只让本场降级为阅读
  return hasDamage?'pending-reshoot':'chapter-only';
}

function uniqueParcel(parcels:Parcel[], label:string) {
  const matches=parcels.filter(parcel=>parcel.label===label);
  if (matches.length!==1) {
    throw new RangeError('出具播放凭据需要该卷唯一一份在馆原件');
  }
  return matches[0]!;
}

function findChapter(parcels:Parcel[], volume:string, key:number) {
  const parcel=uniqueParcel(parcels,volume);
  const entry=scanVolume(parcel.bytes).entries.find(row=>row.key===key);
  if (!entry || entry.state!=='ready') {
    throw new RangeError('章节原件不可读，不能证明仅可阅读状态');
  }
  return entry;
}

// 用占位编号替换档案中的 id 字段后，重算对凭据体的承诺
function recomputeId(raw:Buffer, metaSize:number) {
  const body=raw.subarray(0,raw.length-HASH);
  const doc=body.subarray(HEADER,HEADER+metaSize);
  const parsed=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(doc)) as PlayMeta;
  parsed.id=EMPTY_ID;
  const zeroed=Buffer.from(JSON.stringify(parsed));
  if (zeroed.length!==metaSize) {
    throw new RangeError('播放凭据编号占位长度异常');
  }
  const rebuilt=Buffer.concat([body.subarray(0,HEADER),zeroed,body.subarray(HEADER+metaSize)]);
  return fingerprint(rebuilt);
}

export function issuePlayProof(request:PlayRequest):Buffer {
  const {guide,marker,volume,key,from,until,observer,parcels}=request;
  labelOf(marker);
  labelOf(volume);
  labelOf(observer);
  checkWindow(from,until);
  const stop=guide.outcome.route.find(row=>row.marker===marker);
  if (!stop || stop.main.state!=='ready' || !stop.main.fingerprint) {
    throw new RangeError('纸本入口没有可读章节，不能出具任何到访凭据');
  }
  const link=stop.support.find(row=>row.volume===volume && row.key===key && row.kind==='media');
  if (!link || !link.root) {
    throw new RangeError('该入口没有登记帧级默克尔根的影像条目');
  }  const parcel=uniqueParcel(parcels,volume);
  const opened=scanVolume(parcel.bytes);
  const entry=opened.entries.find(row=>row.key===key);
  if (!entry) {
    throw new RangeError('卷内找不到凭据所指影像条目');
  }
  // 影像目录自带边界；损坏或截断帧仍在同一份完整影像文件内，可照常解析目录
  const filmBytes=parcel.bytes.subarray(entry.offset,entry.offset+entry.size);
  const scanned=scanFilm(filmBytes);
  const chosen=selectFrames(scanned.frames,from,until);
  if (!chosen.length) {
    throw new RangeError('播放窗口与任何已登记影像区段都不相交');
  }
  const windowFrames:WindowFrame[]=chosen.map(({index,starts,ends,state})=>({index,starts,ends,state}));
  const gaps=buildGaps(windowFrames,from,until);
  const status=deriveStatus(windowFrames,gaps,from,until);

  const blocks:Buffer[]=[];
  for (const frame of chosen) {
    const inclusion=frameInclusionProof(filmBytes,frame.index);
    const head=Buffer.alloc(BLOCK_HEAD);
    head.writeUInt16BE(frame.index,0);
    head.writeUInt32BE(frame.starts,2);
    head.writeUInt32BE(frame.ends,6);
    head.writeUInt8(frame.state==='ready'?0:frame.state==='damaged'?1:2,10);
    let cursor=11;
    for (const sibling of inclusion.siblings) {
      sibling.copy(head,cursor);
      cursor+=HASH;
    }
    inclusion.expectedDigest.copy(head,cursor);
    let payload:Buffer;
    if (frame.state==='ready') {
      if (!frame.bytes) {
        throw new RangeError('完整帧缺少可封装的影像字节');
      }
      payload=frame.bytes;
    } else {
      // 损坏证据：馆内原件当前字节的实际摘要（不携带坏字节本身，凭据不被坏段撑大）
      payload=Buffer.from(fingerprint(filmBytes.subarray(frame.offset,frame.offset+frame.size)),'hex');
    }
    blocks.push(Buffer.concat([head,word(payload.length),payload]));
  }
  const chapterEntry=findChapter(parcels,stop.main.volume,stop.main.key);
  const chapterBytes=Buffer.from(chapterEntry.bytes);

  const meta:PlayMeta={
    id:EMPTY_ID,
    edition:guide.outcome.edition,
    marker,volume,key,
    root:link.root,
    filmDigest:link.expectedDigest,
    chapterDigest:stop.main.fingerprint,
    observer,
    window:{from,until},
    frames:windowFrames,
    gaps,
    status,
  };
  const doc=Buffer.from(JSON.stringify(meta));
  if (doc.length>MAX_META) {
    throw new RangeError('播放凭据档案超出预算');
  }
  const blockBytes=Buffer.concat(blocks);
  const head=Buffer.alloc(HEADER);
  TOKEN.copy(head);
  head.writeUInt32BE(doc.length,4);
  head.writeUInt32BE(blockBytes.length+chapterBytes.length,8);
  // 编号承诺去掉编号字段后的整个凭据体，可由验证端用占位编号独立复算
  const body=Buffer.concat([head,doc,blockBytes,chapterBytes]);
  if (body.length+HASH>PLAY_CAP) {
    throw new RangeError('播放凭据超出传递限制');
  }
  meta.id=fingerprint(body);
  const finalDoc=Buffer.from(JSON.stringify(meta));
  if (finalDoc.length!==doc.length) {
    throw new RangeError('播放凭据档案编号未能定长写入');
  }
  const finalBody=Buffer.concat([head,finalDoc,blockBytes,chapterBytes]);
  return Buffer.concat([finalBody,Buffer.from(fingerprint(finalBody),'hex')]);
}

interface ReopenedBlock extends WindowFrame {
  expectedDigest:Buffer;
  actualDigest:Buffer|null;
  bytes:Buffer|null;
  siblings:Buffer[];
}

export function reopenPlayProof(raw:Buffer) {
  if (raw.length<=HEADER+HASH || raw.length>PLAY_CAP || !raw.subarray(0,4).equals(TOKEN)) {
    throw new RangeError('播放凭据格式或长度不符合要求');
  }
  if (fingerprint(raw.subarray(0,-HASH))!==raw.subarray(-HASH).toString('hex')) {
    throw new RangeError('播放凭据整体摘要不符');
  }
  const reader=new Slice(raw.subarray(0,-HASH));
  reader.cut(TOKEN.length);
  const metaSize=reader.word();
  const payloadSize=reader.word();
  if (metaSize>MAX_META || !payloadSize || payloadSize>MAX_PAYLOAD) {
    throw new RangeError('播放凭据两部分的字节边界无效');
  }
  const meta=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(reader.cut(metaSize))) as PlayMeta;
  checkWindow(meta.window.from,meta.window.until);
  labelOf(meta.marker);
  labelOf(meta.volume);
  labelOf(meta.observer);
  if (!Array.isArray(meta.frames) || !meta.frames.length || meta.frames.length>MAX_FRAMES
      || !Array.isArray(meta.gaps) || !['played','chapter-only','pending-reshoot'].includes(meta.status)) {
    throw new RangeError('播放凭据的帧清单不合规');
  }
  let consumed=0;
  const blocks:ReopenedBlock[]=[];
  for (const declared of meta.frames) {
    const head=reader.cut(BLOCK_HEAD);
    const index=head.readUInt16BE(0);
    const starts=head.readUInt32BE(2);
    const ends=head.readUInt32BE(6);
    const stateCode=head[10]!;
    if (index!==declared.index || starts!==declared.starts || ends!==declared.ends
        || !overlaps(starts,ends,meta.window.from,meta.window.until)) {
      throw new RangeError('播放凭据的帧块与档案声明不一致');
    }
    const state:WindowFrame['state']=stateCode===0?'ready':stateCode===1?'damaged':
      stateCode===2?'truncated':(()=>{throw new RangeError('帧状态码无效');})();
    if (state!==declared.state) {
      throw new RangeError('播放凭据的帧状态与档案不一致');
    }
    const siblings=[];
    for (let level=0;level<TREE_DEPTH;level++) {
      siblings.push(Buffer.from(head.subarray(11+level*HASH,11+(level+1)*HASH)));
    }
    const expectedDigest=Buffer.from(head.subarray(11+TREE_DEPTH*HASH,BLOCK_HEAD));
    if (!verifyInclusion(meta.root,{index,expectedDigest,siblings})) {
      throw new RangeError('帧包含路径不能复算到纸本登记的默克尔根');
    }
    const size=reader.word();
    consumed+=BLOCK_HEAD+4+size;
    const payload=reader.cut(size);
    let bytes:Buffer|null=null;
    let actualDigest:Buffer|null=null;
    if (state==='ready') {
      if (!size || fingerprint(payload)!==expectedDigest.toString('hex')) {
        throw new RangeError('封装的播放字节与目录声明的帧摘要不符');
      }
      bytes=Buffer.from(payload);
    } else {
      if (size!==HASH || payload.equals(expectedDigest)) {
        throw new RangeError('损坏帧必须携带与预期不同的实际摘要证据');
      }
      actualDigest=Buffer.from(payload);
    }
    blocks.push({index,starts,ends,state,expectedDigest,actualDigest,bytes,siblings});
  }
  const chapter=reader.cut(payloadSize-consumed);
  reader.done();
  if (fingerprint(chapter)!==meta.chapterDigest) {
    throw new RangeError('封装章节与纸本登记摘要不符');
  }
  // 时间轴闭合：帧与空白必须无重叠地铺满整个请求区间
  const gaps=buildGaps(meta.frames,meta.window.from,meta.window.until);
  if (JSON.stringify(gaps)!==JSON.stringify(meta.gaps)) {
    throw new RangeError('播放凭据声明的时间空白与帧清单不符');
  }
  const status=deriveStatus(meta.frames,gaps,meta.window.from,meta.window.until);
  if (status!==meta.status) {
    throw new RangeError('播放凭据不能复算为所声称的结论');
  }
  const stop=meta.edition.starts.find(row=>row.marker===meta.marker);
  const link=stop?.supporting.find(row=>row.volume===meta.volume && row.key===meta.key && row.kind==='media');
  if (!link || link.root!==meta.root || link.digest!==meta.filmDigest
      || stop?.main.digest!==meta.chapterDigest) {
    throw new RangeError('播放凭据与纸本版次的登记不一致');
  }
  if (meta.id!==recomputeId(raw,metaSize)) {
    throw new RangeError('播放凭据编号不能复算');
  }
  return {
    fingerprint:fingerprint(raw),
    id:meta.id,
    revision:meta.edition.revision,
    marker:meta.marker,
    observer:meta.observer,
    window:meta.window,
    status,
    frames:blocks.map(block=>({index:block.index,starts:block.starts,ends:block.ends,state:block.state,
      played:block.bytes!==null,
      actualDigest:block.actualDigest?block.actualDigest.toString('hex'):null})),
    gaps,
    chapterBytes:chapter.length,
    mediaBytes:blocks.reduce((sum,block)=>sum+(block.bytes?.length??0),0),
  };
}
