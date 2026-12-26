// 설치 파일 이름에서 한글을 뺀다: "도도 (FirstDodo)_1.0.0_x64-setup.exe" → "FirstDodo_1.0.0_x64-setup.exe"
// productName을 바꾸면 Windows 설치 폴더와 제거 등록 이름이 달라져 업데이트가 따로 설치되므로 파일 이름만 바꾼다.
import { existsSync, readFileSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../src-tauri/', import.meta.url));
const { productName, mainBinaryName } = JSON.parse(readFileSync(join(root, 'tauri.conf.json'), 'utf8'));
const target = join(root, 'target');
for (const base of [target, ...readdirSync(target).map((d) => join(target, d))]) {
  for (const kind of ['nsis', 'msi', 'dmg', 'deb', 'rpm', 'appimage']) {
    const dir = join(base, 'release', 'bundle', kind);
    if (!existsSync(dir)) continue;
    for (const file of readdirSync(dir)) {
      const name = file.normalize('NFC'); // macOS는 한글을 풀어 쓴 꼴(NFD)로 돌려줄 수 있다
      if (!name.startsWith(productName)) continue;
      const to = mainBinaryName + name.slice(productName.length);
      renameSync(join(dir, file), join(dir, to));
      console.log(to);
    }
  }
}
