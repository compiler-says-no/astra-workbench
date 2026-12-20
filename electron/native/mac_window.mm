#import <Cocoa/Cocoa.h>
#include <node_api.h>

// 让窗口在 macOS「显示桌面 / 台前调度 / Exposé」时保持原地不动（NSWindowCollectionBehaviorStationary）
static napi_value setStationary(napi_env env, napi_callback_info info) {
  napi_value result;
  napi_get_boolean(env, false, &result);
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) return result;
  void* data = nullptr;
  size_t len = 0;
  if (napi_get_buffer_info(env, argv[0], &data, &len) != napi_ok || !data || len < sizeof(void*)) return result;
  @autoreleasepool {
    void* nativePtr = *(void**)data; // buffer 里存放的是窗口原生对象指针（macOS: NSView*）
    if (!nativePtr) return result;
    NSObject* obj = (__bridge NSObject*)nativePtr;
    NSWindow* win = nil;
    if ([obj isKindOfClass:[NSWindow class]]) win = (NSWindow*)obj;
    else if ([obj isKindOfClass:[NSView class]]) win = [(NSView*)obj window];
    if (!win) return result;
    // 使用干净的集合行为：固定不动 + 加入所有工作区 + 全屏辅助（去掉 FullScreenPrimary/Managed，否则显示桌面仍会把它带走）
    NSWindowCollectionBehavior behavior =
      NSWindowCollectionBehaviorStationary |
      NSWindowCollectionBehaviorCanJoinAllSpaces |
      NSWindowCollectionBehaviorFullScreenAuxiliary;
    [win setCollectionBehavior:behavior];
    napi_get_boolean(env, true, &result);
  }
  return result;
}


static napi_value describe(napi_env env, napi_callback_info info) {
  napi_value result;
  napi_get_undefined(env, &result);
  size_t argc = 1;
  napi_value argv[1];
  if (napi_get_cb_info(env, info, &argc, argv, nullptr, nullptr) != napi_ok || argc < 1) return result;
  void* data = nullptr; size_t len = 0;
  if (napi_get_buffer_info(env, argv[0], &data, &len) != napi_ok || !data || len < sizeof(void*)) return result;
  @autoreleasepool {
    void* nativePtr = *(void**)data;
    if (!nativePtr) return result;
    NSObject* obj = (__bridge NSObject*)nativePtr;
    NSWindow* win = nil;
    if ([obj isKindOfClass:[NSWindow class]]) win = (NSWindow*)obj;
    else if ([obj isKindOfClass:[NSView class]]) win = [(NSView*)obj window];
    if (!win) return result;
    NSString* desc = [NSString stringWithFormat:@"cls=%@ winCls=%@ num=%ld visible=%d beh=%lu level=%ld frame=%@ title=%@",
      NSStringFromClass([obj class]), NSStringFromClass([win class]), (long)[win windowNumber], (int)[win isVisible],
      (unsigned long)[win collectionBehavior], (long)[win level], NSStringFromRect([win frame]), [win title] ?: @""];
    napi_create_string_utf8(env, desc.UTF8String, NAPI_AUTO_LENGTH, &result);
  }
  return result;
}

NAPI_MODULE_INIT() {
  napi_value dfn;
  napi_create_function(env, "describe", NAPI_AUTO_LENGTH, describe, nullptr, &dfn);
  napi_set_named_property(env, exports, "describe", dfn);
  napi_value fn;
  napi_create_function(env, "setStationary", NAPI_AUTO_LENGTH, setStationary, nullptr, &fn);
  napi_set_named_property(env, exports, "setStationary", fn);
  return exports;
}
