const assert = require('node:assert/strict');
const { Vec3 } = require('vec3');
const { Session } = require('./server');
for (const version of ['1.8.8','1.12.2','1.16.5','1.21.4','26.1']) {
  const Column = require('prismarine-chunk')(version);
  const src = new Column();
  const pos = new Vec3(0,0,0);
  for (const y of [src.minY, 2, 15, 16, 65, 111]) {
    for (let x=0;x<16;x++) src.setBlockStateId(pos.set(x,y,(x*3+1)%16), x%2 ? 16 : 32);
  }
  const frame = Session.prototype.encodeChunk.call({version}, {x:2,z:-3,bitMap:src.getMask(),chunkData:src.dump()});
  assert.ok(frame);
  let at=10;
  for(let s=0;s<24;s++) {
    const len=frame.readUInt16LE(at); at+=2;
    const pal=Array.from({length:len},(_,j)=>frame.readUInt16LE(at+j*2)); at+=len*2;
    for(let i=0;i<4096;i++) {
      const id=pal[len===1?0:len<=256?frame[at+i]:frame.readUInt16LE(at+2*i)];
      const y=s*16-64+(i>>8);
      const expected=y<src.minY||y>=src.minY+src.sections.length*16?0:src.getBlockStateId(pos.set(i&15,y,(i>>4)&15));
      assert.equal(id,expected,`${version} section ${s}, cell ${i}`);
    }
    at+=len===1?0:len<=256?4096:8192;
    assert.equal(frame[at++],0);
  }
  assert.equal(frame.length,at+256);
  console.log(version,'98304 cells OK');
}
