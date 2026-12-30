# 도도 (FirstDodo)

마스터 키보드(MIDI)로 피아노를 처음부터 배우는 앱. Tauri로 만든 설치형 앱이며 인터넷과 서버 없이 동작한다(유튜브 연동만 인터넷 필요).

## 빌드

필요한 것: Node 20+, Rust(stable), Windows는 Visual Studio C++ 빌드 도구, macOS·iOS는 Xcode. Rust 버전은 `rust-toolchain.toml`이 stable로 맞춘다. `node_modules`는 OS마다 다르니 다른 OS에서 복사해 오지 말고 `npm install`로 새로 받는다.

```powershell
npm install
npm run dev
npm run build
```

`npm run dev`는 앱을 바로 띄우고, `npm run build`는 설치 파일을 `src-tauri/target/release/bundle`에 만든다. 설치 파일 이름에는 한글을 넣지 않는다: 빌드 뒤 `tools/rename-installers.mjs`가 `FirstDodo_…`로 바꾼다(`npx tauri build`로 직접 만들면 바뀌지 않는다).

| 플랫폼 | MIDI | 유튜브 | 비고 |
|---|---|---|---|
| Windows | 네이티브 | 앱 안에서 재생 | VST3 음원, ASIO 출력 지원 |
| macOS | 네이티브 | 시스템 브라우저로 열기 | VST3·AU 음원 지원. Mac에서 빌드 |
| Linux | 네이티브 | 시스템 브라우저로 열기 | 그 OS에서 빌드해야 한다 |
| iOS | 네이티브(CoreMIDI) | 시스템 브라우저로 열기 | AUv3 음원 지원. `npx tauri ios init` 필요 |
| Android | 미지원 | 앱 안에서 재생 | MIDI 플러그인을 따로 만들어야 한다 |

2026-12-26 기준으로 실제로 빌드하고 실행해 본 플랫폼은 Windows, macOS(Apple Silicon), iOS 시뮬레이터다. 실제 iPhone·iPad, Linux, Android는 아직이며, 확인하면 이 문장을 고쳐 적는다. 남은 일은 [TODO.md](TODO.md)에 있다.

### Mac에서 Windows용 만들기

`cargo-xwin`, Homebrew의 `llvm`·`lld`·`nsis`, `rustup target add x86_64-pc-windows-msvc`가 필요하다.

```sh
RUSTFLAGS="--remap-path-prefix=$HOME=~" LC_ALL=en_US.UTF-8 PATH=/opt/homebrew/opt/llvm/bin:$PATH npm run build -- --runner cargo-xwin --target x86_64-pc-windows-msvc --bundles nsis
```

- 설치 파일은 `src-tauri/target/x86_64-pc-windows-msvc/release/bundle/nsis`에 생긴다.
- `RUSTFLAGS`가 없으면 이 Mac의 사용자 이름이 든 경로가 앱 안에 남는다. 공개할 파일은 꼭 넣는다.
- `LC_ALL`이 없으면 앱 이름의 한글 때문에 `makensis`가 `std::bad_alloc`으로 죽는다.
- Mac에서는 실행해 볼 수 없으니 Windows PC에서 확인한다.

### 공개할 Mac 앱 만들기

회사 인증서(Developer ID)는 쓰지 않는다. 임시 서명(`-`)이라 처음 열 때 시스템 설정에서 허용해야 한다. 서명을 아예 빼면 내려받은 앱이 손상됐다고 나온다.

```sh
APPLE_SIGNING_IDENTITY="-" RUSTFLAGS="--remap-path-prefix=$HOME=~" npx tauri build --bundles app
ditto -ck --keepParent "src-tauri/target/release/bundle/macos/도도 (FirstDodo).app" FirstDodo-mac.zip
```

### iOS

```sh
npx tauri ios init
npx tauri ios build --debug --target aarch64-sim
```

- `src-tauri/gen/apple`은 다시 만들어지는 폴더라 직접 고치지 않는다. 설정은 `tauri.conf.json`의 `bundle.iOS`에 넣고 `ios init`을 다시 한다. Info.plist에 들어갈 값(상태 표시줄, 장면 선언)은 `src-tauri/Info.ios.plist`에 적으면 빌드할 때 합쳐진다.
- 실제 기기는 서명 팀(`APPLE_DEVELOPMENT_TEAM` 환경 변수)이 필요하다.
- "Simulator SDK 27.3 is not installed"로 멈추면 Xcode의 Settings > Components에서 그 판의 시뮬레이터를 설치한다.

## 구조

- `public/engine.js` 악보·채점·간격 반복·오늘의 연습 (화면과 무관, 테스트 대상)
- `public/curriculum.js` 레슨과 곡. 모든 곡은 25건반 범위 안에 있다
- `public/sight.js` 처음 보는 악보 읽기: 단계별 악보 만들기와 단계 조절
- `public/importer.js` MusicXML·MXL·MIDI 읽기
- `public/youtube.js` 링크 해석, 영상과 악보 맞추기, 플레이어
- `public/staff.js` 악보 그리기, `audio.js` 내장 음원(`public/piano`의 녹음 샘플, 읽기 전에는 합성음), `input.js` 건반 입력
- `public/i18n.js`, `en.js` 화면 언어. 새 문구는 `T(...)`로 감싸고 `en.js`에 영어를 더한다 (빠지면 테스트가 실패한다)
- `public/platform.js` 앱과 개발용 브라우저의 차이(저장, MIDI)
- `src-tauri/src` 네이티브 MIDI(`midi.rs`)와 저장(`store.rs`)
- `public/about.html`, `privacy.html` 앱 정보와 개인정보처리방침(설정 창 맨 아래에서 연다). 한국어와 영어가 한 파일에 있다. 저장하는 것이나 인터넷 연결이 바뀌면 `privacy.html`의 두 언어와 시행일을 함께 고친다. 바깥 링크를 더하면 `src-tauri/capabilities/default.json`에도 허용한다. `main`에 올리면 `.github/workflows/pages.yml`이 https://blueriderx.github.io/FirstDodo/ 에도 올린다
- `public/icon.svg` 앱 아이콘 원본. 고친 뒤 `npx tauri icon public/icon.svg`로 `src-tauri/icons`를 다시 만든다
- `tools/collect-scores.mjs` 기본 악보 수집 (`--check`는 주소만 확인)
- `tools/piano-samples.mjs` FreePats YDP 그랜드 SF2에서 `public/piano`를 만든다 (ffmpeg 필요). CC BY 3.0이라 설정 창의 출처 표기와 `public/piano/LICENSE.txt`를 지우지 않는다
- `tools/dev-server.mjs` 앱을 빌드하지 않고 화면만 확인하는 개발용 서버

`identifier`(`app.learnpiano.desktop`)는 연습 기록의 저장 위치라서 앱 이름이 바뀌어도 그대로 둔다.

## 검사

```powershell
npm test
```

## 외부 음원

설정의 "피아노 소리"에서 고른다.

| OS | 음원 | 소리 출력 |
|---|---|---|
| Windows | VST3 | WASAPI, ASIO |
| macOS | VST3, AU | CoreAudio(기본 출력 장치, 128프레임) |
| iOS | AUv3 | RemoteIO |

Windows와 macOS에서는 같은 실행 파일을 `--vst-host`로 띄운 별도 프로세스에서 돌아서, 음원이 죽어도 앱은 내장 소리로 계속된다. iOS는 자식 프로세스를 쓸 수 없어 앱 안의 스레드에서 돌고, 음원 자체는 iOS가 따로 돌린다.

`src-tauri/src`에서:

- `vst.rs` 앱 쪽: 음원 찾기, 켜고 끄기, 건반 신호를 바로 전달
- `vst_host.rs` 공통 음원 루프: 명령, 예약 연주, 음색 저장
- `host_win.rs`, `host_mac.rs`, `host_ios.rs` OS별 창과 이벤트. `host_apple.rs`는 macOS·iOS 공통
- `asio.rs`, `core_audio.rs` 소리 출력
- `vst_plugin.rs` VST3, `au.rs` Audio Unit
- 고른 음색은 앱 데이터 폴더의 `vst/<번호>.state`에 저장된다. 같은 VST3도 Windows와 macOS의 번호가 다르다

macOS에서 debug 빌드는 환경 변수 `DODO_VST3_DIR`의 폴더도 찾는다. 앱을 서명해 배포할 때(hardened runtime)는 다른 회사의 플러그인을 열 수 있게 `com.apple.security.cs.disable-library-validation` 권한이 필요해 `src-tauri/Entitlements.plist`에 넣어 두었다.

측정 도구 (Windows, `src-tauri`에서):

- `cargo run --example devices` 출력 장치별 실제 지연
- `cargo run --example loopback -- <초> <파일>` 스피커로 나가는 소리 녹음
- `VST_PLUGIN=<경로> cargo test --lib -- --ignored --nocapture offline` 플러그인만 따로 확인

ASIO는 Steinberg의 SDK를 쓰지 않고 필요한 함수만 직접 선언했다. 앱을 배포하려면 ASIO·VST 이름과 로고 사용 조건을 먼저 확인한다.

## 후원

| 카카오페이 | 토스 |
| --- | --- |
| <img src="public/kakao.jpg" width="180" alt="카카오페이 후원 QR 코드"> | <img src="public/toss.jpg" width="180" alt="토스 후원 QR 코드"> |

휴대폰에서는 [카카오페이 링크](https://qr.kakaopay.com/2810060111426499510029069c402730)를 누르세요.
