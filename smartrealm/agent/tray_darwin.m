//go:build darwin

#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>

@interface SRAppDelegate : NSObject <NSApplicationDelegate, NSWindowDelegate, WKScriptMessageHandler>
@property (strong) NSStatusItem *statusItem;
@property (strong) NSMenu *statusMenu;
@property (strong) NSMenuItem *menuStatusTitle;
@property (strong) NSMenuItem *menuStatusDetail;
@property (strong) NSMenuItem *menuSysProxy;
@property (strong) NSMenuItem *menuTun;
@property (strong) NSMenuItem *menuRemote;
@property (strong) NSWindow *mainWindow;
@property (strong) WKWebView *webView;
@property (strong) NSString *panelURL;
@property (strong) NSString *actionBaseURL;
@property (strong) NSData *lastIconData;
@property (strong) NSString *lastTooltip;
@property (assign) BOOL autoShowOnLaunch;
@property (assign) BOOL menuBarHidden;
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
    [appMenu addItemWithTitle:@"退出 SmartRealm" action:@selector(quitSmartRealm:) keyEquivalent:@"q"];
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

- (void)buildStatusMenu {
    NSMenu *menu = [[NSMenu alloc] initWithTitle:@"SmartRealm"];
    menu.autoenablesItems = NO;

    self.menuStatusTitle = [[NSMenuItem alloc] initWithTitle:@"○  SmartRealm · 待机中" action:nil keyEquivalent:@""];
    self.menuStatusTitle.enabled = NO;
    [menu addItem:self.menuStatusTitle];

    self.menuStatusDetail = [[NSMenuItem alloc] initWithTitle:@"    打开主窗口即可一键开启加速" action:nil keyEquivalent:@""];
    self.menuStatusDetail.enabled = NO;
    [menu addItem:self.menuStatusDetail];

    [menu addItem:[NSMenuItem separatorItem]];

    NSMenuItem *openItem = [[NSMenuItem alloc] initWithTitle:@"打开 SmartRealm 主窗口" action:@selector(showMainWindow:) keyEquivalent:@""];
    openItem.target = self;
    [menu addItem:openItem];

    [menu addItem:[NSMenuItem separatorItem]];

    self.menuSysProxy = [[NSMenuItem alloc] initWithTitle:@"系统代理" action:@selector(menuActionToggleSysProxy:) keyEquivalent:@""];
    self.menuSysProxy.target = self;
    [menu addItem:self.menuSysProxy];

    self.menuTun = [[NSMenuItem alloc] initWithTitle:@"TUN 虚拟网卡" action:@selector(menuActionToggleTun:) keyEquivalent:@""];
    self.menuTun.target = self;
    [menu addItem:self.menuTun];

    self.menuRemote = [[NSMenuItem alloc] initWithTitle:@"允许本机被远程控制" action:@selector(menuActionToggleRemote:) keyEquivalent:@""];
    self.menuRemote.target = self;
    [menu addItem:self.menuRemote];

    NSMenuItem *autoItem = [[NSMenuItem alloc] initWithTitle:@"自动择优线路" action:@selector(menuActionAutoRoute:) keyEquivalent:@""];
    autoItem.target = self;
    [menu addItem:autoItem];

    [menu addItem:[NSMenuItem separatorItem]];

    NSMenuItem *quitItem = [[NSMenuItem alloc] initWithTitle:@"退出 SmartRealm" action:@selector(quitSmartRealm:) keyEquivalent:@""];
    quitItem.target = self;
    [menu addItem:quitItem];

    self.statusMenu = menu;
}

- (void)ensureStatusItemVisible:(BOOL)visible {
    self.menuBarHidden = !visible;
    if (!visible) {
        if (self.statusItem) {
            [[NSStatusBar systemStatusBar] removeStatusItem:self.statusItem];
            self.statusItem = nil;
        }
        return;
    }
    if (!self.statusItem) {
        self.statusItem = [[NSStatusBar systemStatusBar] statusItemWithLength:NSVariableStatusItemLength];
        self.statusItem.menu = self.statusMenu;
        if (self.lastIconData) {
            [self updateIconBytes:self.lastIconData];
        }
        if (self.lastTooltip) {
            self.statusItem.button.toolTip = self.lastTooltip;
        } else {
            self.statusItem.button.toolTip = @"SmartRealm";
        }
    }
}

- (void)postLocalAction:(NSString *)actionName {
    if (!self.actionBaseURL || self.actionBaseURL.length == 0 || !actionName) return;
    NSURL *u = [NSURL URLWithString:self.actionBaseURL];
    if (!u) return;
    NSMutableURLRequest *req = [NSMutableURLRequest requestWithURL:u];
    req.HTTPMethod = @"POST";
    [req setValue:@"application/json" forHTTPHeaderField:@"Content-Type"];
    NSData *body = [NSJSONSerialization dataWithJSONObject:@{@"action": actionName} options:0 error:nil];
    req.HTTPBody = body;
    [[[NSURLSession sharedSession] dataTaskWithRequest:req completionHandler:^(NSData *d, NSURLResponse *r, NSError *e) {
        (void)d; (void)r; (void)e;
    }] resume];
}

- (void)menuActionToggleSysProxy:(id)sender { (void)sender; [self postLocalAction:@"toggleSysProxy"]; }
- (void)menuActionToggleTun:(id)sender      { (void)sender; [self postLocalAction:@"toggleTun"]; }
- (void)menuActionAutoRoute:(id)sender      { (void)sender; [self postLocalAction:@"auto"]; }
- (void)menuActionToggleRemote:(id)sender {
    (void)sender;
    if (self.menuRemote.state == NSControlStateValueOn) {
        [self postLocalAction:@"stopRemote"];
    } else {
        [self postLocalAction:@"startRemote"];
    }
}

- (void)quitSmartRealm:(id)sender {
    (void)sender;
    [self postLocalAction:@"quit"];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(250 * NSEC_PER_MSEC)), dispatch_get_main_queue(), ^{
        [NSApp terminate:nil];
    });
}

- (void)applicationDidFinishLaunching:(NSNotification *)notification {
    (void)notification;
    self.remoteWindows = [NSMutableDictionary dictionary];

    // Regular macOS desktop app: shows in Dock, Cmd+Tab, and opens a real resizable window
    [NSApp setActivationPolicy:NSApplicationActivationPolicyRegular];
    [self setupMainMenu];
    [self buildStatusMenu];

    if (self.panelURL && self.panelURL.length > 0) {
        self.actionBaseURL = [self.panelURL stringByReplacingOccurrencesOfString:@"/panel?" withString:@"/api/action?"];
    }

    if (!self.menuBarHidden) {
        [self ensureStatusItemVisible:YES];
    }

    // Native landscape desktop application window (940x640 unified macOS window)
    NSRect frame = NSMakeRect(0, 0, 940, 640);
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
    self.mainWindow.minSize = NSMakeSize(780, 520);
    self.mainWindow.maxSize = NSMakeSize(1440, 1000);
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
    }

    if (self.autoShowOnLaunch) {
        [self showMainWindow:nil];
    }
}

// JS -> Native bridge for native window dragging and titlebar double-click zoom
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

// Clicking Dock icon reopens and focuses the main window
- (BOOL)applicationShouldHandleReopen:(NSApplication *)sender hasVisibleWindows:(BOOL)flag {
    (void)sender;
    (void)flag;
    [self showMainWindow:nil];
    return YES;
}

// Clicking red close button on main window hides it to background without stopping VPN;
// closing a Remote Desktop child window closes and releases that child window cleanly.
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

- (void)showMainWindow:(id)sender {
    (void)sender;
    if (!self.mainWindow) return;
    [self.mainWindow makeKeyAndOrderFront:nil];
    [NSApp activateIgnoringOtherApps:YES];
}

- (void)openRemoteWindowWithURL:(NSString *)urlStr title:(NSString *)title {
    if (!urlStr || urlStr.length == 0) return;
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
    self.lastIconData = data;
    if (!self.statusItem || !self.statusItem.button) return;
    NSImage *img = [[NSImage alloc] initWithData:data];
    if (!img) return;
    [img setSize:NSMakeSize(18, 18)];
    img.template = NO;
    self.statusItem.button.image = img;
}

- (void)updateTooltip:(NSString *)tip {
    self.lastTooltip = tip;
    if (!self.statusItem || !self.statusItem.button) return;
    self.statusItem.button.toolTip = tip;
}

- (void)updateMenuTitle:(NSString *)title
                 detail:(NSString *)detail
             sysProxyOn:(BOOL)sysProxyOn
                  tunOn:(BOOL)tunOn
               remoteOn:(BOOL)remoteOn {
    if (self.menuStatusTitle && title) {
        self.menuStatusTitle.title = title;
    }
    if (self.menuStatusDetail && detail) {
        self.menuStatusDetail.title = detail;
    }
    if (self.menuSysProxy) {
        self.menuSysProxy.state = sysProxyOn ? NSControlStateValueOn : NSControlStateValueOff;
    }
    if (self.menuTun) {
        self.menuTun.state = tunOn ? NSControlStateValueOn : NSControlStateValueOff;
    }
    if (self.menuRemote) {
        self.menuRemote.state = remoteOn ? NSControlStateValueOn : NSControlStateValueOff;
    }
}

@end

void sr_mac_start(const char *panelURL, const void *iconBytes, int iconLen, int autoShow, int showMenuBar) {
    @autoreleasepool {
        [NSApplication sharedApplication];
        srDelegate = [[SRAppDelegate alloc] init];
        srDelegate.autoShowOnLaunch = (autoShow != 0);
        srDelegate.menuBarHidden = (showMenuBar == 0);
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

void sr_mac_update_menu(const char *title, const char *detail, int sysProxyOn, int tunOn, int remoteOn) {
    @autoreleasepool {
        NSString *t = title ? [NSString stringWithUTF8String:title] : @"";
        NSString *d = detail ? [NSString stringWithUTF8String:detail] : @"";
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate updateMenuTitle:t
                                     detail:d
                                 sysProxyOn:(sysProxyOn != 0)
                                      tunOn:(tunOn != 0)
                                   remoteOn:(remoteOn != 0)];
            }
        });
    }
}

void sr_mac_set_menubar_visible(int visible) {
    @autoreleasepool {
        dispatch_async(dispatch_get_main_queue(), ^{
            if (srDelegate) {
                [srDelegate ensureStatusItemVisible:(visible != 0)];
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
