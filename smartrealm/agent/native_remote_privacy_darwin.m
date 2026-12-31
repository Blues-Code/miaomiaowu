//go:build darwin

#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>

extern void srMacPrivacyInterrupted(void);

// 窗口只在主线程创建和销毁；抓屏线程只读不可变的窗口编号。
static NSArray<NSWindow *> *shields;
static NSSet<NSNumber *> *shieldIDs;
static id screenObserver;

NSSet<NSNumber *> *srMacPrivacyWindowIDs(void) {
    @synchronized ([NSWindow class]) { return shieldIDs; }
}

static void hideShields(void) {
    if (screenObserver) {
        [NSNotificationCenter.defaultCenter removeObserver:screenObserver];
        screenObserver = nil;
    }
    for (NSWindow *window in shields) [window orderOut:nil];
    shields = nil;
    @synchronized ([NSWindow class]) { shieldIDs = nil; }
}

void sr_mac_privacy_hide(void) {
    if (NSThread.isMainThread) hideShields();
    else dispatch_async(dispatch_get_main_queue(), ^{ hideShields(); });
}

int sr_mac_privacy_show(void) {
    if (NSThread.isMainThread) return 0;
    dispatch_semaphore_t ready = dispatch_semaphore_create(0);
    __block int success = 0;
    dispatch_async(dispatch_get_main_queue(), ^{
        NSMutableArray *windows = [NSMutableArray array];
        NSMutableSet *ids = [NSMutableSet set];
        NSArray<NSScreen *> *screens = NSScreen.screens;
        for (NSScreen *screen in screens) {
            NSWindow *window = [[NSWindow alloc] initWithContentRect:screen.frame
                styleMask:NSWindowStyleMaskBorderless backing:NSBackingStoreBuffered defer:NO];
            window.releasedWhenClosed = NO;
            window.backgroundColor = NSColor.blackColor;
            window.opaque = YES;
            window.hasShadow = NO;
            window.ignoresMouseEvents = YES;
            window.canHide = NO;
            window.hidesOnDeactivate = NO;
            window.level = CGShieldingWindowLevel() + 1;
            window.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces |
                NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorStationary |
                NSWindowCollectionBehaviorIgnoresCycle;
            [window setFrame:screen.frame display:YES];
            [window orderFrontRegardless];
            if (window) [windows addObject:window];
            if (!window.visible || window.windowNumber <= 0 || !NSContainsRect(window.frame, screen.frame)) break;
            [ids addObject:@(window.windowNumber)];
        }
        shields = [windows copy];
        if (ids.count > 0 && ids.count == screens.count) {
            @synchronized ([NSWindow class]) { shieldIDs = [ids copy]; }
            // 热插拔、分辨率变更后，旧的遮罩不再能保证覆盖，停止远控。
            screenObserver = [NSNotificationCenter.defaultCenter
                addObserverForName:NSApplicationDidChangeScreenParametersNotification
                object:nil queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note) {
                    srMacPrivacyInterrupted();
                }];
            success = 1;
        } else {
            hideShields();
        }
        dispatch_semaphore_signal(ready);
    });
    if (dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 2 * NSEC_PER_SEC))) return 0;
    return success;
}
