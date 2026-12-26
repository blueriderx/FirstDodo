//! macOS 쪽 음원 프로세스: CoreAudio 출력, 플러그인 창(NSWindow), 이벤트 처리.
use crate::au::Unit;
use crate::vst_host::{say, Instrument, SAVE};
use block2::RcBlock;
use objc2::{msg_send, rc::Retained, runtime::AnyObject, sel, Encode, Encoding, MainThreadMarker};
use objc2_app_kit::*;
use objc2_audio_toolbox::*;
use objc2_core_foundation::{CFRetained, CFRunLoop, CFString, CFURL, kCFRunLoopDefaultMode};
use objc2_foundation::*;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    ffi::c_void,
    ptr::{null_mut, NonNull},
    sync::{
        atomic::{AtomicPtr, Ordering::Relaxed},
        Arc,
    },
    time::{Duration, Instant},
};
use vst3::{
    Class, ComPtr, ComWrapper,
    Steinberg::{Vst::IEditControllerTrait, *},
};

fn mtm() -> MainThreadMarker {
    MainThreadMarker::new().unwrap() // 음원 프로세스의 주 루프는 메인 스레드에서 돈다
}

pub fn scan_init() {}
pub fn init() {
    let mtm = mtm();
    let app = NSApplication::sharedApplication(mtm);
    app.setActivationPolicy(NSApplicationActivationPolicy::Accessory); // Dock 아이콘 없이, 창을 열 때만 앞으로 온다
    app.setMainMenu(Some(&menu(mtm)));
    app.finishLaunching();
    // 화면이 꺼지거나 App Nap에 들어가도 소리가 늦어지지 않게 한다
    let options = NSActivityOptions::LatencyCritical | NSActivityOptions::UserInitiatedAllowingIdleSystemSleep;
    std::mem::forget(NSProcessInfo::processInfo().beginActivityWithOptions_reason(options, &NSString::from_str("FirstDodo instrument")));
}
/// 보이지 않는 메뉴. ⌘W와 플러그인 창 안의 글자 편집 단축키만 쓴다.
fn menu(mtm: MainThreadMarker) -> Retained<NSMenu> {
    let bar = NSMenu::new(mtm);
    let top = NSMenuItem::new(mtm);
    let sub = NSMenu::new(mtm);
    let keys = [("Close", sel!(performClose:), "w"), ("Undo", sel!(undo:), "z"), ("Redo", sel!(redo:), "Z"), ("Cut", sel!(cut:), "x"), ("Copy", sel!(copy:), "c"), ("Paste", sel!(paste:), "v"), ("Select All", sel!(selectAll:), "a")];
    for (title, action, key) in keys {
        let item = unsafe { NSMenuItem::initWithTitle_action_keyEquivalent(mtm.alloc(), &NSString::from_str(title), Some(action), &NSString::from_str(key)) };
        sub.addItem(&item);
    }
    top.setSubmenu(Some(&sub));
    bar.addItem(&top);
    bar
}
/// 고를 출력이 없다(기본 출력 장치를 따른다)
pub fn outputs() -> Value {
    json!([])
}

pub use crate::host_apple::{device_id, mix_rate, output, start, Audio};

/// 이벤트를 처리하며 최대 15ms 기다린다
pub fn pump() {
    let app = NSApplication::sharedApplication(mtm());
    let mut until = NSDate::dateWithTimeIntervalSinceNow(0.015);
    while let Some(e) = app.nextEventMatchingMask_untilDate_inMode_dequeue(NSEventMask::Any, Some(&until), unsafe { NSDefaultRunLoopMode }, true) {
        app.sendEvent(&e);
        until = NSDate::distantPast();
    }
    watch_editor();
}

// ---------- 플러그인 창 ----------
struct Editor {
    window: Retained<NSWindow>,
    size: NSSize,
    view: Option<ComPtr<IPlugView>>,
    _frame: Option<ComPtr<IPlugFrame>>,
    _controller: Option<Retained<AnyObject>>,
}
thread_local! {
    static EDITOR: RefCell<Option<Editor>> = const { RefCell::new(None) };
}
struct Frame(Retained<NSWindow>);
impl Class for Frame {
    type Interfaces = (IPlugFrame,);
}
impl IPlugFrameTrait for Frame {
    unsafe fn resizeView(&self, view: *mut IPlugView, size: *mut ViewRect) -> tresult {
        let r = &*size;
        self.0.setContentSize(NSSize::new((r.right - r.left) as f64, (r.bottom - r.top) as f64));
        if let Some(v) = vst3::ComRef::from_raw(view) {
            v.onSize(size);
        }
        kResultOk
    }
}

/// 빨간 단추나 ⌘W로 닫혔는지, 사용자가 크기를 바꿨는지 본다
fn watch_editor() {
    let closed = EDITOR.with(|e| e.borrow().as_ref().is_some_and(|e| !e.window.isVisible() && !e.window.isMiniaturized()));
    if closed {
        return close_editor();
    }
    EDITOR.with(|e| {
        let Ok(mut e) = e.try_borrow_mut() else { return };
        let Some(e) = e.as_mut() else { return };
        let size = e.window.contentLayoutRect().size;
        if size == e.size {
            return;
        }
        e.size = size;
        if let Some(v) = e.view.as_ref().filter(|v| unsafe { v.canResize() } == kResultTrue) {
            let mut r = ViewRect { left: 0, top: 0, right: size.width as i32, bottom: size.height as i32 };
            unsafe { v.onSize(&mut r) };
        }
    });
}
pub fn close_editor() {
    let Some(e) = EDITOR.with(|e| e.borrow_mut().take()) else { return };
    if let Some(v) = &e.view {
        unsafe {
            v.setFrame(null_mut());
            v.removed();
        }
    }
    // 창 없는 Accessory 앱이 활성으로 남으면 도도로 키보드 포커스가 안 돌아가므로, 활성일 때만 부모를 앞으로 보낸다
    let me = NSApplication::sharedApplication(mtm());
    if me.isActive() {
        if let Some(parent) = NSRunningApplication::runningApplicationWithProcessIdentifier(std::os::unix::process::parent_id() as i32) {
            if me.respondsToSelector(sel!(yieldActivationToApplication:)) {
                me.yieldActivationToApplication(&parent);
            }
            parent.activateWithOptions(NSApplicationActivationOptions::empty());
        }
    }
    e.window.orderOut(None);
    e.window.setContentView(None);
    SAVE.store(true, Relaxed); // 창을 닫을 때마다 고른 음색을 저장한다
    say(json!({ "ev": "editor", "open": false }));
}

fn window(mtm: MainThreadMarker, name: &str, size: NSSize, resizable: bool) -> Retained<NSWindow> {
    let mut style = NSWindowStyleMask::Titled | NSWindowStyleMask::Closable | NSWindowStyleMask::Miniaturizable;
    if resizable {
        style |= NSWindowStyleMask::Resizable;
    }
    let rect = NSRect::new(NSPoint::new(0.0, 0.0), size);
    let w = unsafe { NSWindow::initWithContentRect_styleMask_backing_defer(mtm.alloc(), rect, style, NSBackingStoreType::Buffered, false) };
    unsafe { w.setReleasedWhenClosed(false) };
    w.setTitle(&NSString::from_str(&format!("{name} - FirstDodo")));
    w
}
/// 화면 가운데에 두되 화면보다 크지 않게 하고 앞으로 가져온다
fn show(w: &NSWindow, mtm: MainThreadMarker) {
    if let Some(s) = w.screen().or_else(|| NSScreen::mainScreen(mtm)) {
        let (a, f) = (s.visibleFrame(), w.frame());
        let size = NSSize::new(f.size.width.min(a.size.width), f.size.height.min(a.size.height));
        let at = NSPoint::new(a.origin.x + (a.size.width - size.width) / 2.0, a.origin.y + (a.size.height - size.height) / 2.0);
        w.setFrame_display(NSRect::new(at, size), true);
    }
    #[allow(deprecated)] // 앱이 yieldActivation으로 넘겨주면 activate만으로 앞으로 온다. 옛 macOS를 위해 이쪽을 쓴다
    NSApplication::sharedApplication(mtm).activateIgnoringOtherApps(true);
    w.makeKeyAndOrderFront(None);
    w.orderFrontRegardless();
}

pub fn open_editor(plugin: &Instrument, name: &str) -> Result<(), String> {
    let mtm = mtm();
    if let Some(w) = EDITOR.with(|e| e.borrow().as_ref().map(|e| e.window.clone())) {
        w.deminiaturize(None);
        show(&w, mtm);
        return Ok(());
    }
    let editor = match plugin {
        Instrument::Vst(p, _) => unsafe { vst_editor(p, name, mtm)? },
        Instrument::Au(u) => au_editor(u, name, mtm)?,
    };
    show(&editor.window, mtm);
    EDITOR.with(|e| *e.borrow_mut() = Some(editor));
    say(json!({ "ev": "editor", "open": true }));
    Ok(())
}

unsafe fn vst_editor(plugin: &crate::vst_plugin::Plugin, name: &str, mtm: MainThreadMarker) -> Result<Editor, String> {
    let view = ComPtr::from_raw(plugin.controller.createView(Vst::ViewType::kEditor)).ok_or("이 플러그인에는 조작 창이 없습니다")?;
    if view.isPlatformTypeSupported(kPlatformTypeNSView) != kResultTrue {
        return Err("이 플러그인의 창은 macOS에서 열 수 없습니다".into());
    }
    let mut r = ViewRect { left: 0, top: 0, right: 800, bottom: 600 };
    view.getSize(&mut r);
    let size = |r: &ViewRect| NSSize::new((r.right - r.left).max(50) as f64, (r.bottom - r.top).max(50) as f64);
    let w = window(mtm, name, size(&r), view.canResize() == kResultTrue);
    let frame = ComWrapper::new(Frame(w.clone())).to_com_ptr::<IPlugFrame>().unwrap();
    view.setFrame(frame.as_ptr());
    let content = w.contentView().ok_or("플러그인 창을 열지 못했습니다")?;
    if view.attached(Retained::as_ptr(&content) as *mut c_void, kPlatformTypeNSView) != kResultOk {
        view.setFrame(null_mut());
        w.close();
        return Err("플러그인 창을 열지 못했습니다".into());
    }
    if view.getSize(&mut r) == kResultOk {
        w.setContentSize(size(&r));
    }
    Ok(Editor { size: w.contentLayoutRect().size, window: w, view: Some(view), _frame: Some(frame), _controller: None })
}

/// uiViewForAudioUnit:withSize:의 첫 인자. 런타임이 확인하는 형식 이름에 맞춘다.
#[repr(transparent)]
struct AuRef(AudioUnit);
unsafe impl Encode for AuRef {
    const ENCODING: Encoding = Encoding::Pointer(&Encoding::Struct("ComponentInstanceRecord", &[]));
}

fn au_editor(u: &Unit, name: &str, mtm: MainThreadMarker) -> Result<Editor, String> {
    let (view, controller) = match unsafe { cocoa_view(u.unit) } {
        Some(v) => (v, None),
        None => {
            let c = view_controller(u.unit).ok_or("이 플러그인에는 조작 창이 없습니다")?;
            let v: Retained<NSView> = unsafe { msg_send![&*c, view] };
            (v, Some(c))
        }
    };
    let mut size = view.frame().size;
    if size.width < 50.0 || size.height < 50.0 {
        size = NSSize::new(480.0, 320.0);
    }
    let w = window(mtm, name, size, false);
    w.setContentView(Some(&view));
    Ok(Editor { size: w.contentLayoutRect().size, window: w, view: None, _frame: None, _controller: controller })
}

/// AUv2의 Cocoa 창: 묶음 안의 공장 클래스가 NSView를 만든다
unsafe fn cocoa_view(unit: AudioUnit) -> Option<Retained<NSView>> {
    let (mut size, mut writable) = (0u32, 0u8);
    if AudioUnitGetPropertyInfo(unit, kAudioUnitProperty_CocoaUI, kAudioUnitScope_Global, 0, &mut size, &mut writable) != 0 || (size as usize) < size_of::<AudioUnitCocoaViewInfo>() {
        return None;
    }
    let mut buf = vec![0usize; size as usize / size_of::<usize>() + 1];
    if AudioUnitGetProperty(unit, kAudioUnitProperty_CocoaUI, kAudioUnitScope_Global, 0, NonNull::new_unchecked(buf.as_mut_ptr().cast()), NonNull::from(&mut size)) != 0 {
        return None;
    }
    let info = &*(buf.as_ptr() as *const AudioUnitCocoaViewInfo);
    let url = CFRetained::<CFURL>::from_raw(info.mCocoaAUViewBundleLocation);
    let class = CFRetained::<CFString>::from_raw(info.mCocoaAUViewClass[0]);
    let url: &NSURL = &*(&*url as *const CFURL as *const NSURL); // 같은 객체(toll-free bridged)
    let class = NSBundle::bundleWithURL(url)?.classNamed(&NSString::from_str(&class.to_string()))?;
    let factory: Retained<AnyObject> = msg_send![msg_send![class, alloc], init];
    msg_send![&*factory, uiViewForAudioUnit: AuRef(unit), withSize: NSSize::new(0.0, 0.0)]
}

/// AUv3 창: 뷰 컨트롤러를 달라고 하면 블록으로 준다
fn view_controller(unit: AudioUnit) -> Option<Retained<AnyObject>> {
    let got = Arc::new(AtomicPtr::<AnyObject>::new(null_mut()));
    let g = got.clone();
    let block = RcBlock::new(move |vc: *mut AnyObject| {
        if let Some(vc) = unsafe { Retained::retain(vc) } {
            g.store(Retained::into_raw(vc), Relaxed);
        }
    });
    let ptr: *const block2::Block<dyn Fn(*mut AnyObject)> = &*block;
    if unsafe { AudioUnitSetProperty(unit, kAudioUnitProperty_RequestViewController, kAudioUnitScope_Global, 0, &ptr as *const _ as *const c_void, size_of_val(&ptr) as u32) } != 0 {
        return None;
    }
    let until = Instant::now() + Duration::from_secs(3);
    while got.load(Relaxed).is_null() && Instant::now() < until {
        CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, 0.01, true);
    }
    unsafe { Retained::from_raw(got.swap(null_mut(), Relaxed)) }
}
