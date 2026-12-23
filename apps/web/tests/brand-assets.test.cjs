const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname,'..');
const read = p => fs.readFileSync(path.join(root,p),'utf8');
test('connected-house brand mark matches the primary assets and app icon', () => {
 const source=read('src/components/brand/ConnectAndBuildsLogo.tsx');
 const paths=['M7.5 19.5 18.8 9.5 30 19.5V28','M17.3 22V30.7L29.7 38.8 40.4 30.4'];
 for (const file of ['src/app/icon.svg','public/brand/logo-mark.svg','public/brand/logo-primary.svg','public/brand/logo-primary-dark.svg']) {
  const svg=read(file);
  for(const d of paths){ assert.ok(svg.includes(d)); assert.ok(source.includes(d)); }
  for(const color of ['#7D301A','#B94D24','#FEF7EC'])assert.ok(svg.includes(color));
 }
 assert.ok(!source.includes('helmet'));
});
test('favicon and installable icon sizes are correct and metadata busts old cached icons',()=>{
 for(const [name,size] of [['favicon-16x16.png',16],['favicon-32x32.png',32],['favicon-48x48.png',48],['apple-touch-icon.png',180],['icon-192.png',192],['icon-512.png',512]]) {
  const bytes=fs.readFileSync(path.join(root,'public',name));assert.equal(bytes.readUInt32BE(16),size);assert.equal(bytes.readUInt32BE(20),size);
 }
 const ico=fs.readFileSync(path.join(root,'public/favicon.ico'));assert.equal(ico.readUInt16LE(2),1);assert.equal(ico.readUInt16LE(4),3);
 assert.ok(read('src/app/layout.tsx').includes('/favicon.ico?v=connected-house'));
 assert.ok(JSON.parse(read('public/site.webmanifest')).icons.every(i=>i.src.includes('?v=connected-house')));
});

test('public-facing brand is consistently Connect and Build, singular', () => {
  function checkTree(dir) {
    for (const entry of fs.readdirSync(path.join(root, dir), {withFileTypes: true})) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) checkTree(file);
      else if (/\.(?:tsx?|svg|webmanifest|css)$/.test(file)) {
        assert.doesNotMatch(read(file), /\band Builds\b/i, file);
      }
    }
  }
  checkTree('src');
  checkTree('public');
  const logo = read('src/components/brand/ConnectAndBuildsLogo.tsx');
  assert.match(logo, /alt="Connect and Build"/);
  assert.match(logo, />and Build<\/span>/);
  assert.equal(JSON.parse(read('public/site.webmanifest')).name, 'Connect and Build');
  assert.match(read('public/brand/og-card.svg'), /AND BUILD<\/tspan>/);
  assert.match(read('src/lib/po-pdf.ts'), /"CONNECT AND BUILD"/);
  assert.match(read('src/app/layout.tsx'), /\/og\.png\?v=connect-and-build/);
  // Existing external clients still use these stable wire-level headers.
  assert.match(read('src/lib/integrations.ts'), /X-ConnectAndBuilds-Signature/);
});
