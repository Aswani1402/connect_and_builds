const sharp = require('sharp');
const fs = require('node:fs/promises');
const path = require('node:path');
const root = path.resolve(__dirname, '..', 'public');
const mark = path.join(root,'brand','logo-mark.svg');
async function main() {
  const icons = [];
  for (const size of [16,32,48,180,192,512]) {
    const file = size <=48 ? `favicon-${size}x${size}.png` : size===180 ? 'apple-touch-icon.png' : `icon-${size}.png`;
    // Render the same vector at every size. For maskable app icons add padding
    // so the two strokes stay in the platform-controlled safe area.
    let buffer;
    if(size>=192) {
      const inner=Math.round(size*.79);
      buffer=await sharp(mark).resize(inner,inner).extend({top:Math.floor((size-inner)/2),bottom:Math.ceil((size-inner)/2),left:Math.floor((size-inner)/2),right:Math.ceil((size-inner)/2),background:'#FEF7EC'}).png().toBuffer();
    } else buffer=await sharp(mark).resize(size,size).png().toBuffer();
    await fs.writeFile(path.join(root,file),buffer);
    if(size<=48) icons.push({size,buffer});
  }
  const header=Buffer.alloc(6+16*icons.length);header.writeUInt16LE(1,2);header.writeUInt16LE(icons.length,4);
  let offset=header.length;
  icons.forEach(({size,buffer},i)=>{const at=6+i*16;header[at]=size;header[at+1]=size;header.writeUInt16LE(1,at+4);header.writeUInt16LE(32,at+6);header.writeUInt32LE(buffer.length,at+8);header.writeUInt32LE(offset,at+12);offset+=buffer.length;});
  await fs.writeFile(path.join(root,'favicon.ico'),Buffer.concat([header,...icons.map(i=>i.buffer)]));
}
main().catch(error=>{console.error(error);process.exit(1)});
