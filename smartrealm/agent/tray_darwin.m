//go:build darwin

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface SRAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler>
@property (strong) NSStatusItem *statusItem;
@property (strong) NSPopover *popover;
@property (strong) WKWebView *popoverWebView;
@property (strong) NSWindow *mainWindow;
@property (strong) WKWebView *webView;
@property (strong) NSString *panelURL;
@property (assign) BOOL autoShowOnLaunch;
@property (strong) NSMutableDictionary<NSString *, NSWindow *> *remoteWindows;
@end

static SRAppDelegate *srDelegate = nil;

@implementation SRAppDelegate

- (void)setupMainMenu {
    NSMenu *mainMenu = [[NSMenu alloc] init];
    NSMenuItem *appItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:appItem];

    NSMenu *appMenu = [[NSMenu alloc] initWithTitle:@"SmartRealm"];
    [appMenu addItemWithTitle:@"显示主窗口" action:@selector(showMainWindow:) keyEquivalent:@"0"];
    [appMenu addItem:[NSMenuItem separatorItem]];
    [appMenu addItemWithTitle:@"关闭当前窗口" action:@selector(performClose:) keyEquivalent:@"w"];
    [appMenu addItemWithTitle:@"退出 SmartRealm" action:@selector(terminate:) keyEquivalent:@"q"];
    [appItem setSubmenu:appMenu];

    // Edit menu so Cmd+C / Cmd+V / Cmd+A work inside inputs and remote desktop
    NSMenuItem *editItem = [[NSMenuItem alloc] init];
    [mainMenu addItem:editItem];
    NSMenu *editMenu = [[NSMenu alloc] initWithTitle:@"编辑"];
    [editMenu addItemWithTitle:@"撤销" action:@selector(undo:) keyEquivalent:@"z"];
    [editMenu addItemWithTitle:@"剪切" action:@selector(cut:) keyEquivalent:@"x"];
    [editMenu addItemWithTitle:@"拷贝" action:@selector(copy:) keyEquivalent:@"c"];
    [editMenu addItemWithTitle:@"粘贴" action:@selector(paste:) keyEquivalent:@"v"];
    [editMenu addItemWithTitle:@"全选" action:@selector(selectAll:) keyEquivalent:@"a"];
    [editItem setSubmenu:editMenu];

    [NSApp setMainMenu:mainMenu];
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    (void)notification;
    self.remoteWindows = [NSMutableDictionary dictionary];

    // Regular macOS desktop app: shows in Dock, Cmd+Tab, and opens a real resizable window
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    [self setupMainMenu];

    // 1. Classic independent Menu Bar S icon -> compact floating NSPopover (360x520)
    self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
    NSStatusBarButton *btn = self.statusItem.button;
    btn.target = self;
    btn.action = @selector(togglePopover:);
    btn.toolTip = @"SmartRealm";

    self.popover = [[NSPopover alloc] init];
    self.popover.contentSize = NSMakeSize(360, 520);
    self.popover.behavior = NSPopoverBehaviorTransient;
    self.popover.animates = YES;

    WKWebViewConfiguration *popCfg = [[WKWebViewConfiguration alloc] init];
    popCfg.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    self.popoverWebView = [[WKWebView alloc] initWithFrame:NSMakeRect(0, 0, 360, 520) configuration:popCfg];
    self.popoverWebView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    NSViewController *popVC = [[NSViewController alloc] init];
    popVC.view = self.popoverWebView;
    self.popover.contentViewController = popVC;

    // 2. Independent Desktop Main Window (1080x720 spacious macOS window)
    NSRect frame = NSMakeRect(0, 0, 1080, 720);
    NSWindowStyleMask style = NSWindowStyleMaskTitled |
                              NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable |
                              NSWindowStyleMaskResizable |
                              NSWindowStyleMaskFullSizeContentView;
    self.mainWindow = [[NSWindow alloc] initWithContentRect:frame
                                                  styleMask:style
                                                    backing:NSBackingStoreBuffered
                                                      defer:NO];
    self.mainWindow.title = @"SmartRealm";
    self.mainWindow.titleVisibility = NSWindowTitleHidden;
    self.mainWindow.titlebarAppearsTransparent = YES;
    self.mainWindow.movableByWindowBackground = NO;
    self.mainWindow.minSize = NSMakeSize(900, 620);
    self.mainWindow.maxSize = NSMakeSize(1600, 1100);
    self.mainWindow.releasedWhenClosed = NO;
    self.mainWindow.delegate = self;
    [self.mainWindow center];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    cfg.preferences.javaScriptCanOpenWindowsAutomatically = NO;
    [cfg.userContentController addScriptMessageHandler:self name:@"srNative"];

    self.webView = [[WKWebView alloc] initWithFrame:self.mainWindow.contentView.bounds configuration:cfg];
    self.webView.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [self.mainWindow.contentView addSubview:self.webView];

    if (self.panelURL && self.panelURL.length > 0) {
        NSURL *u = [NSURL URLWithString:self.panelURL];
        if (u) {
            [self.webView loadRequest:[NSURLRequest requestWithURL:u]];
        }
        NSString *miniStr = [self.panelURL stringByAppendingString:@"&mode=mini"];
        NSURL *miniU = [NSURL URLWithString:miniStr];
        if (miniU) {
            [self.popoverWebView loadRequest:[NSURLRequest requestWithURL:miniU]];
        }
    }

    if (self.autoShowOnLaunch) {
        [self showMainWindow:nil];
    }
}

// JS -> Native bridge for native window dragging & titlebar double-click zoom
- (void)userContentController:(WKUserContentController *)userContentController
      didReceiveScriptMessage:(WKScriptMessage *)message {
    (void)userContentController;
    if (![message.name isEqualToString:@"srNative"]) return;
    if (![message.body isKindOfClass:[NSDictionary class]]) return;
    NSDictionary *dict = (NSDictionary *)message.body;
    NSString *action = dict[@"action"];
    if (![action isKindOfClass:[NSString class]]) return;

    if ([action isEqualToString:@"drag"]) {
        NSEvent *ev = [NSApp currentEvent];
        if (ev && self.mainWindow) {
            [self.mainWindow performWindowDragWithEvent:ev];
        }
    } else if ([action isEqualToString:@"zoom"]) {
        if (self.mainWindow) {
            [self.mainWindow performZoom:nil];
        }
    }
}

// Clicking Dock icon reopens and focuses the main desktop window
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    (void)sender;
    (void)flag;
    [self showMainWindow:nil];
    return YES;
}

// Clicking red close button on main window hides it without stopping VPN;
// closing a Remote Desktop child window closes and releases it cleanly.
- (BOOL)windowShouldClose:(NSWindow *)sender {
    if (sender == self.mainWindow) {
        [sender orderOut:nil];
        return NO;
    }
    return YES;
}

- (void)windowWillClose:(NSNotification *)notification {
    NSWindow *w = notification.object;
    if (!w || w == self.mainWindow) return;
    NSArray<NSString *> *keys = [self.remoteWindows allKeysForObject:w];
    for (NSString *k in keys) {
        [self.remoteWindows removeObjectForKey:k];
    }
}

- (void)togglePopover:(id)sender {
    (void)sender;
    if (!self.statusItem || !self.statusItem.button || !self.popover) return;
    if (self.popover.isShown) {
        [self.popover performClose:nil];
    } else {
        [self.popover showRelativeToRect:self.statusItem.button.bounds
                                  ofView:self.statusItem.button
                           preferredEdge:NSRectEdgeMinY];
        [NSApp activateIgnoringOtherApps:YES];
    }
}

- (void)showMainWindow:(id)sender {
    (void)sender;
    if (self.popover && self.popover.isShown) {
        [self.popover performClose:nil];
    }
    if (!self.mainWindow) return;
    [self.mainWindow makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)openRemoteWindowWithURL:(NSString *)urlStr title:(NSString *)title {
    if (!urlStr || urlStr.length == 0) return;
    if (self.popover && self.popover.isShown) {
        [self.popover performClose:nil];
    }
    NSString *key = (title && title.length > 0) ? title : urlStr;
    NSWindow *existing = self.remoteWindows[key];
    if (existing) {
        [existing makeKeyAndOrderFront:nil];
        [NSApp activateIgnoringOtherApps:YES];
        return;
    }

    NSRect frame = NSMakeRect(0, 0, 1240, 780);
    NSWindowStyleMask style = NSWindowStyleMaskTitled |
                              NSWindowStyleMaskClosable |
                              NSWindowStyleMaskMiniaturizable |
                              NSWindowStyleMaskResizable;
    NSWindow *win = [[NSWindow alloc] initWithContentRect:frame
                                                styleMask:style
                                                  backing:NSBackingStoreBuffered
                                                    defer:NO];
    win.title = (title && title.length > 0) ? title : @"SmartRealm 远程桌面";
    win.minSize = NSMakeSize(800, 520);
    win.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
    win.releasedWhenClosed = NO;
    win.delegate = self;
    [win center];

    WKWebViewConfiguration *cfg = [[WKWebViewConfiguration alloc] init];
    if (@available(macOS 10.12, *)) {
        cfg.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
    }
    WKWebView *wv = [[WKWebView alloc] initWithFrame:win.contentView.bounds configuration:cfg];
    wv.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    [win.contentView addSubview:wv];

    NSURL *u = [NSURL URLWithString:urlStr];
    if (u) {
        [wv loadRequest:[NSURLRequest requestWithURL:u]];
    }

    self.remoteWindows[key] = win;
    [win makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)updateIconBytes:(NSData *)data {
    if (!self.statusItem || !self.statusItem.button) return;
    NSImage *img = [[NSImage alloc] initWithData:data];
    if (!img) return;
    [img setSize:NSMakeSize(18, 18)];
    img.template = NO;
    self.statusItem.button.image = img;
}

- (void)updateTooltip:(NSString *)tip {
    if (!self.statusItem || !self.statusItem.button) return;
    self.statusItem.button.toolTip = tip;
}

@end

void sr_mac_start(const char *panelURL, const void *iconBytes, int iconLen, int autoShow) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        srDelegate = [[SRAppDelegate alloc] init];
        srDelegate.autoShowOnLaunch = (autoShow != 0);
        if (panelURL) {
            srDelegate.panelURL = [NSString stringWithUTF8String:panelURL];
        }
        [NSApp setDelegate:srDelegate];
        if (iconBytes && iconLen > 0) {
            NSData *data = [NSData dataWithBytes:iconBytes length:(NSUInteger)iconLen];
            dispatch_async(dispatch_get_main_queue(), ^{
                [srDelegate updateIconBytes:data];
            });
        }
        [NSApp run];
    }
}

void sr_mac_set_icon(const void *iconBytes, int iconLen) {
    if (!iconBytes || iconLen <= 0) return;
    @autoreleasepool {
        NSData *data = [NSData dataWithBytes:iconBytes length:(NSUInteger)iconLen];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate updateIconBytes:data];
            }
        });
    }
}

void sr_mac_set_tooltip(const char *tip) {
    if (!tip) return;
    @autoreleasepool {
        NSString *s = [NSString stringWithUTF8String:tip];
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate updateTooltip:s];
            }
        });
    }
}

void sr_mac_open_remote_window(const char *urlStr, const char *title) {
    if (!urlStr) return;
    @autoreleasepool {
        NSString *u = [NSString stringWithUTF8String:urlStr];
        NSString *t = title ? [NSString stringWithUTF8String:title] : @"SmartRealm 远程桌面";
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate openRemoteWindowWithURL:u title:t];
            }
        });
    }
}

void sr_mac_show_popover(void) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate showMainWindow:nil];
            }
        });
    }
}

void sr_mac_stop(void) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate && srDelegate.mainWindow) {
                [srDelegate.mainWindow orderOut:nil];
            }
            [NSApp terminate:nil];
        });
    }
}
