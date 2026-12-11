import { createHash } from 'node:crypto';
import { FILM_DIGEST, FILM_ENTRY, FILM_HEADER } from './film.js';

// 帧级默克尔树：叶子只绑定影像目录条目（含原字节摘要），
// 因此中段帧损坏或截断不会改变树根，目录本身仍可由纸本版次独立信任。
export const TREE_DEPTH=7;
export const TREE_LEAVES=1<<TREE_DEPTH; // 128，大于影像区段上限 90
const EMPTY_ROOT='0'.repeat(64);
// 空位叶子使用域分离的固定哈希，保证树中每个节点始终为 32 字节
const EMPTY_LEAF=createHash('sha256').update(Buffer.from('FEMPTY')).digest();

function sha256(...parts:Buffer[]) {
  return createHash('sha256').update(Buffer.concat(parts)).digest();
}

// 目录条目内的原字节摘要位于每条 ENTRY 的第 10 字节起，共 32 字节
export function frameDigest(directoryEntry:Buffer) {
  if (directoryEntry.length!==FILM_ENTRY) {
    throw new RangeError('影像目录条目长度不合规');
  }
  return Buffer.from(directoryEntry.subarray(10,10+FILM_DIGEST));
}

function leafHash(index:number, expectedDigest:Buffer) {
  const at=Buffer.alloc(2);
  at.writeUInt16BE(index);
  return sha256(Buffer.from('FLEAF'),at,expectedDigest);
}

function nodeHash(level:number, left:Buffer, right:Buffer) {
  return sha256(Buffer.from('FNODE'),Buffer.from([level]),left,right);
}

function buildLeaves(film:Buffer, count:number) {
  const leaves:Buffer[]=[];
  for (let index=0;index<TREE_LEAVES;index++) {
    leaves.push(index<count
      ? leafHash(index,frameDigest(film.subarray(FILM_HEADER+index*FILM_ENTRY,
          FILM_HEADER+(index+1)*FILM_ENTRY)))
      : EMPTY_LEAF);
  }
  return leaves;
}

function reduce(leaves:Buffer[]) {
  let level=leaves;
  for (let step=0;step<TREE_DEPTH;step++) {
    const next:Buffer[]=[];
    for (let pos=0;pos<level.length;pos+=2) {
      next.push(nodeHash(step,level[pos]!,level[pos+1]!));
    }
    level=next;
  }
  return level[0]!;
}

export function filmMerkleRoot(film:Buffer) {
  if (film.length<FILM_HEADER+FILM_DIGEST || !film.subarray(0,4).equals(Buffer.from('VID1'))) {
    throw new RangeError('影像文件头无效，不能计算帧级根');
  }
  const count=film.readUInt16BE(4);
  if (!count || count>TREE_LEAVES) {
    throw new RangeError('影像区段数量超出默克尔树容量');
  }
  const end=FILM_HEADER+count*FILM_ENTRY;
  if (film.subarray(end,end+FILM_DIGEST).toString('hex')
      !==createHash('sha256').update(film.subarray(0,end)).digest('hex')) {
    throw new RangeError('影像目录摘要不符，不能信任帧级根');
  }
  return reduce(buildLeaves(film,count)).toString('hex');
}

export interface InclusionProof {
  index:number;
  expectedDigest:Buffer;
  siblings:Buffer[];
}

export function frameInclusionProof(film:Buffer, index:number):InclusionProof {
  if (!Number.isInteger(index) || index<0 || index>=TREE_LEAVES) {
    throw new RangeError('默克尔包含路径的帧号无效');
  }
  const count=film.readUInt16BE(4);
  if (index>=count) {
    throw new RangeError('默克尔包含路径指向不存在的帧');
  }
  const entry=film.subarray(FILM_HEADER+index*FILM_ENTRY,FILM_HEADER+(index+1)*FILM_ENTRY);
  const expectedDigest=frameDigest(entry);
  const siblings:Buffer[]=[];
  let level=buildLeaves(film,count);
  let cursor=index;
  for (let step=0;step<TREE_DEPTH;step++) {
    const side=cursor%2===0?cursor+1:cursor-1;
    siblings.push(level[side]!);
    const next:Buffer[]=[];
    for (let pos=0;pos<level.length;pos+=2) {
      next.push(nodeHash(step,level[pos]!,level[pos+1]!));
    }
    level=next;
    cursor=cursor>>1;
  }
  return {index,expectedDigest,siblings};
}
export function verifyInclusion(root:string, proof:InclusionProof) {
  if (root===EMPTY_ROOT || !/^[a-f0-9]{64}$/.test(root)
      || !Number.isInteger(proof.index) || proof.index<0 || proof.index>=TREE_LEAVES
      || !Buffer.isBuffer(proof.expectedDigest) || proof.expectedDigest.length!==FILM_DIGEST
      || !Array.isArray(proof.siblings) || proof.siblings.length!==TREE_DEPTH
      || proof.siblings.some(x=>!Buffer.isBuffer(x) || x.length!==FILM_DIGEST)) {
    return false;
  }
  let node=leafHash(proof.index,proof.expectedDigest);
  let cursor=proof.index;
  for (let step=0;step<TREE_DEPTH;step++) {
    const sibling=proof.siblings[step]!;
    node=cursor%2===0?nodeHash(step,node,sibling):nodeHash(step,sibling,node);
    cursor=cursor>>1;
  }
  return node.toString('hex')===root;
}
