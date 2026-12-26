//! iOS 쪽 음원 루프: 자식 프로세스를 쓸 수 없어 앱 안의 스레드에서 돈다.
//! 소리는 RemoteIO(host_apple), 음원 창은 AUv3가 주는 UIViewController를 화면 위에 띄운다(UIKit은 메인 스레드에서만).
use crate::vst_host::{out, Instrument, Out, SAVE};
use block2::RcBlock;
use dispatch2::DispatchQueue;
use objc2::{rc::Retained, runtime::AnyObject, MainThreadMarker};
use objc2_audio_toolbox::*;
use objc2_foundation::*;
use objc2_ui_kit::*;
use serde_json::json;
use std::{
    cell::RefCell,
    ffi::c_void,
    ptr::NonNull,
    sync::{
        atomic::{AtomicU32, Ordering::Relaxed},
        Once,
    },
    time::Duration,
};

pub use crate::host_apple::{device_id, mix_rate, output, start, Audio};

pub fn init() {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| unsafe {
        let center = NSNotificationCenter::defaultCenter();
        let observe = |name: &NSString, f: fn()| {
            let block = RcBlock::new(move |_: NonNull<NSNotification>| f());
            std::mem::forget(center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block));
        };
        // iOS는 뒤로 간 앱을 예고 없이 끝낸다: 그 전에 음색을 저장한다
        observe(&NSString::from_str("UIApplicationDidEnterBackgroundNotification"), || SAVE.store(true, Relaxed));
        // AUv3 확장 프로세스가 죽었다: 음원 루프가 끝나고 화면은 내장 소리로 돌아간다
        let gone: &NSString = &*(kAudioComponentInstanceInvalidationNotification as *const _ as *const NSString);
        observe(gone, || crate::au::DEAD.store(true, Relaxed));
    });
}

/// 최대 15ms 쉰다. 가끔 메인 스레드에서 창이 쓸어내려 닫혔는지 본다.
pub fn pump() {
    static TICK: AtomicU32 = AtomicU32::new(0);
    std::thread::sleep(Duration::from_millis(15));
    if TICK.fetch_add(1, Relaxed) % 20 == 0 {
        DispatchQueue::main().exec_async(|| {
            let gone = EDITOR.with(|e| e.borrow().as_ref().is_some_and(|e| e.nav.presentingViewController().is_none() && !e.nav.isBeingPresented()));
            if gone {
                closed();
            }
        });
    }
}

// ---------- 음원 창 ----------
struct Editor {
    nav: Retained<UINavigationController>,
    out: Out,
}
thread_local! {
    static EDITOR: RefCell<Option<Editor>> = const { RefCell::new(None) };
}

/// 메인 스레드: 창을 내리고 음색을 저장한다
fn closed() {
    let Some(e) = EDITOR.with(|e| e.borrow_mut().take()) else { return };
    if e.nav.presentingViewController().is_some() {
        e.nav.dismissViewControllerAnimated_completion(true, None);
    }
    SAVE.store(true, Relaxed);
    (e.out)(json!({ "ev": "editor", "open": false }));
}
pub fn close_editor() {
    DispatchQueue::main().exec_async(closed);
}

pub fn open_editor(plugin: &Instrument, name: &str) -> Result<(), String> {
    let Instrument::Au(u) = plugin else { return Err("이 플러그인에는 조작 창이 없습니다".into()) };
    let (name, out) = (name.to_string(), out());
    // 컨트롤러는 메인이 아닌 스레드로 온다. 붙잡아 두고 메인 스레드로 넘긴다
    let block = RcBlock::new(move |vc: *mut AnyObject| {
        let vc = unsafe { Retained::retain(vc) }.map_or(0, |v| Retained::into_raw(v) as usize);
        let (name, out) = (name.clone(), out.clone());
        DispatchQueue::main().exec_async(move || present(vc, &name, out));
    });
    let ptr: *const block2::Block<dyn Fn(*mut AnyObject)> = &*block;
    let status = unsafe { AudioUnitSetProperty(u.unit, kAudioUnitProperty_RequestViewController, kAudioUnitScope_Global, 0, &ptr as *const _ as *const c_void, size_of_val(&ptr) as u32) };
    if status != 0 {
        return Err("이 플러그인에는 조작 창이 없습니다".into());
    }
    std::mem::forget(block); // AU가 언제 부를지 몰라 놓아 두지 않는다
    Ok(())
}

fn top(mtm: MainThreadMarker) -> Option<Retained<UIViewController>> {
    // 장면을 쓰는 앱에서는 keyWindow가 비어 있을 수 있어 장면의 창에서 찾는다
    let scenes = UIApplication::sharedApplication(mtm).connectedScenes();
    let mut c = scenes
        .iter()
        .filter_map(|s| s.downcast::<UIWindowScene>().ok())
        .flat_map(|s| s.windows().to_vec())
        .find_map(|w| w.rootViewController())?;
    while let Some(p) = c.presentedViewController() {
        c = p;
    }
    Some(c)
}

fn present(vc: usize, name: &str, out: Out) {
    let mtm = MainThreadMarker::new().unwrap();
    let Some(vc) = (unsafe { Retained::from_raw(vc as *mut UIViewController) }) else {
        return out(json!({ "ev": "warn", "text": "이 플러그인에는 조작 창이 없습니다" }));
    };
    if EDITOR.with(|e| e.borrow().is_some()) {
        return;
    }
    let Some(top) = top(mtm) else { return out(json!({ "ev": "warn", "text": "플러그인 창을 열지 못했습니다" })) };
    vc.setTitle(Some(&NSString::from_str(name)));
    // 가로 화면에서는 쓸어내려 닫을 수 없어 닫기 단추를 둔다
    let handler = RcBlock::new(|_: NonNull<UIAction>| closed());
    let action = unsafe { UIAction::actionWithHandler(&*handler as *const _ as *mut _, mtm) };
    let done = UIBarButtonItem::initWithBarButtonSystemItem_primaryAction(mtm.alloc(), UIBarButtonSystemItem::Close, Some(&action));
    vc.navigationItem().setRightBarButtonItem(Some(&done));
    // 음원 화면이 투명한 제목줄 밑에 깔리면 터치를 가져가, 제목줄을 쓸어내려도 닫히지 않는다
    vc.setEdgesForExtendedLayout(UIRectEdge::None);
    let nav = UINavigationController::initWithRootViewController(mtm.alloc(), &vc);
    if let Some(v) = nav.view() {
        v.setBackgroundColor(Some(&UIColor::systemBackgroundColor()));
    }
    top.presentViewController_animated_completion(&nav, true, None);
    EDITOR.with(|e| *e.borrow_mut() = Some(Editor { nav, out: out.clone() }));
    out(json!({ "ev": "editor", "open": true }));
}
