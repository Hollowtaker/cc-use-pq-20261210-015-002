import { packVolume,scanVolume } from '../src/booklet.js';
import type { Parcel } from '../src/catalog/stock.js';
import { fingerprint,type Edition,type Link } from '../src/edition/manifest.js';
import { packFilm,scanFilm,type Frame } from '../src/catalog/film.js';
import { filmMerkleRoot } from '../src/catalog/film-tree.js';

const book1={key:2,kind:'chapter' as const,bytes:Buffer.from('上册：古巷')};
const label={key:15,kind:'caption' as const,bytes:Buffer.from('西巷入口\n图中可见木门')};
const book2={key:3,kind:'chapter' as const,bytes:Buffer.from('下册：旧市')};
const film={key:12,kind:'media' as const,bytes:Buffer.from([1,7,4,2,0,67,30])};

function makeLink(volume:string, entry:typeof book1|typeof label|typeof film):Link {
  return {volume,key:entry.key,kind:entry.kind,digest:fingerprint(entry.bytes)};
}

// 三段连续可播、中段留空的合成短片：0-200 / 250-350 / 350-700
export const filmClips:Frame[]=[
  {starts:0,ends:200,bytes:Buffer.from('clip-one-001')},
  {starts:250,ends:350,bytes:Buffer.from('clip-two-002')},
  {starts:350,ends:700,bytes:Buffer.from('clip-three-003')},
];

export function filmedCollection(revision=8) {
  const filmBytes=packFilm(filmClips);
  const root=filmMerkleRoot(filmBytes);
  const media={key:film.key,kind:'media' as const,bytes:filmBytes};
  const parcels:Parcel[] = [
    {label:'volume-a',owner:'front-desk',bytes:packVolume(revision,[book1,label])},
    {label:'volume-b',owner:'side-desk',bytes:packVolume(revision,[book2,media])},
  ];
  const mediaLink:Link={volume:'volume-b',key:film.key,kind:'media',
    digest:fingerprint(filmBytes),root};
  const edition:Edition={revision,volumes:parcels.map(({label,owner})=>({label,owner})),starts:[
    {marker:'old-lane',from:1,through:19,main:makeLink('volume-a',book1),
      supporting:[makeLink('volume-a',label),mediaLink]},
    {marker:'old-market',from:22,through:39,main:makeLink('volume-b',book2),
      supporting:[{...mediaLink}]},
  ]};
  return {edition,parcels,root,filmBytes,mediaKey:film.key,mediaVolume:'volume-b'};
}

// 损坏合成短片的中段（第二帧），目录与首尾帧保持完好
export function brokenClipFilm(input:Parcel, mediaKey:number) {
  const bytes=Buffer.from(input.bytes);
  const media=scanVolume(bytes).entries.find(x=>x.key===mediaKey)!;
  const opened=scanFilm(bytes.subarray(media.offset,media.offset+media.size));
  const target=opened.frames[1]!;
  // scanFilm 的帧偏移相对影像文件起点，而影像起点即条目偏移
  const position=media.offset+target.offset;
  bytes[position]=bytes[position]!^0xff;
  return {...input,bytes};
}
export function collection(revision=8) {
  const parcels:Parcel[] = [
    {label:'volume-a',owner:'front-desk',bytes:packVolume(revision,[book1,label])},
    {label:'volume-b',owner:'side-desk',bytes:packVolume(revision,[book2,film])},
  ];
  const edition:Edition={revision,volumes:parcels.map(({label,owner})=>({label,owner})),starts:[
    {marker:'old-lane',from:1,through:19,main:makeLink('volume-a',book1),
      supporting:[makeLink('volume-a',label),makeLink('volume-b',film)]},
    {marker:'old-market',from:22,through:39,main:makeLink('volume-b',book2),supporting:[makeLink('volume-b',film)]},
  ]};
  return {edition,parcels};
}

export function brokenFilm(input:Parcel) {
  const bytes=Buffer.from(input.bytes);
  const media=scanVolume(bytes).entries.find(x=>x.kind==='media')!;
  bytes[media.offset]^=1;
  return {...input,bytes};
}

export function differentMedia(input:Parcel,revision:number) {
  return {...input,bytes:packVolume(revision,[book2,{...film,bytes:Buffer.from([8,5,9,3])}])};
}

export function wrongMediaKind(input:Parcel,revision:number) {
  return {...input,bytes:packVolume(revision,[book2,{...film,kind:'caption',bytes:Buffer.from('所谓影像')}])};
}
