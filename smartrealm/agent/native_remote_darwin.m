//go:build darwin

#import <Cocoa/Cocoa.h>
#import <CoreImage/CoreImage.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <VideoToolbox/VideoToolbox.h>
#import <ImageIO/ImageIO.h>
#import <UniformTypeIdentifiers/UniformTypeIdentifiers.h>
#import <ApplicationServices/ApplicationServices.h>
#import <AudioToolbox/AudioToolbox.h>
#import <CoreAudio/CoreAudio.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <dlfcn.h>
#include <pthread.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

extern NSSet<NSNumber *> *srMacPrivacyWindowIDs(void);
extern void srMacOnEncodedFrame(int codec, int isKey, int width, int height, uint64_t ptsUs, const void *data, int dataLen);
extern void srMacOnAudioPCM(int sampleRate, int channels, const float *samples, int totalFloats);

static dispatch_queue_t srCapQueue(void) {
    static dispatch_queue_t q = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        q = dispatch_queue_create("com.smartrealm.native.capture.ctrl", DISPATCH_QUEUE_SERIAL);
    });
    return q;
}

static dispatch_queue_t srFrameQueue(void) {
    static dispatch_queue_t q = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        q = dispatch_queue_create("com.smartrealm.native.capture.frames", DISPATCH_QUEUE_SERIAL);
    });
    return q;
}

static dispatch_queue_t srAudioQueue(void) {
    static dispatch_queue_t q = nil;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        q = dispatch_queue_create("com.smartrealm.native.capture.audio", DISPATCH_QUEUE_SERIAL);
    });
    return q;
}

// ==================== Permissions (Directly Under 灵域.app!) ====================

int sr_mac_check_screen_perm(void) {
    if (@available(macOS 10.15, *)) {
        return CGPreflightScreenCaptureAccess() ? 1 : 0;
    }
    return 1;
}

int sr_mac_check_access_perm(void) {
    return AXIsProcessTrusted() ? 1 : 0;
}

void sr_mac_request_screen_perm(void) {
    if (@available(macOS 10.15, *)) {
        CGRequestScreenCaptureAccess();
    }
}

void sr_mac_request_access_perm(void) {
    NSDictionary *opts = @{(__bridge id)kAXTrustedCheckOptionPrompt: @YES};
    AXIsProcessTrustedWithOptions((__bridge CFDictionaryRef)opts);
}

// ==================== Display Enumeration & Mode Switching ====================

static pthread_mutex_t gMacDispNameLock = PTHREAD_MUTEX_INITIALIZER;
static NSDictionary<NSNumber *, NSString *> *gMacDispNames = nil;

// ==================== Native macOS Retina 2x Virtual Display (CGVirtualDisplay) ====================
// Exact method signatures verified against macOS CoreGraphics.framework runtime type encodings.

@protocol SRCGVirtualDisplayDescriptor <NSObject>
@property (nonatomic, copy) NSString *name;
@property (nonatomic) unsigned int maxPixelsWide;
@property (nonatomic) unsigned int maxPixelsHigh;
@property (nonatomic) CGSize sizeInMillimeters;
@property (nonatomic) unsigned int productID;
@property (nonatomic) unsigned int vendorID;
@property (nonatomic) unsigned int serialNum;
@property (nonatomic, strong) dispatch_queue_t queue;
@property (nonatomic) CGPoint redPrimary;
@property (nonatomic) CGPoint greenPrimary;
@property (nonatomic) CGPoint bluePrimary;
@property (nonatomic) CGPoint whitePoint;
@property (nonatomic, copy) void (^terminationHandler)(id, NSError *);
@end

@protocol SRCGVirtualDisplayMode <NSObject>
- (instancetype)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)refreshRate;
@end

@protocol SRCGVirtualDisplaySettings <NSObject>
@property (nonatomic) unsigned int hiDPI;
@property (nonatomic, strong) NSArray *modes;
@end

@protocol SRCGVirtualDisplay <NSObject>
- (instancetype)initWithDescriptor:(id)descriptor;
- (BOOL)applySettings:(id)settings;
@property (nonatomic, readonly) CGDirectDisplayID displayID;
@end

static pthread_mutex_t gMacVirtLock = PTHREAD_MUTEX_INITIALIZER;
static id<SRCGVirtualDisplay> gMacVirtualDisplay = nil;
static CGDirectDisplayID gMacVirtualDisplayID = 0;
static CGDirectDisplayID gMacVirtMirroredOrigID = 0;

static BOOL srMacIsDisplayActive(CGDirectDisplayID target) {
    if (target == 0) return NO;
    CGDirectDisplayID ids[16];
    uint32_t count = 0;
    if (CGGetActiveDisplayList(16, ids, &count) != kCGErrorSuccess) return NO;
    for (uint32_t i = 0; i < count; i++) {
        if (ids[i] == target) return YES;
    }
    return NO;
}

void sr_mac_destroy_virtual_display(void) {
    @autoreleasepool {
        pthread_mutex_lock(&gMacVirtLock);
        CGDirectDisplayID mirroredOrig = gMacVirtMirroredOrigID;
        id<SRCGVirtualDisplay> oldDisp = gMacVirtualDisplay;
        gMacVirtMirroredOrigID = 0;
        gMacVirtualDisplayID = 0;
        gMacVirtualDisplay = nil;
        pthread_mutex_unlock(&gMacVirtLock);

        if (mirroredOrig != 0) {
            CGDisplayConfigRef cfg = NULL;
            if (CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess && cfg) {
                CGConfigureDisplayMirrorOfDisplay(cfg, mirroredOrig, kCGNullDirectDisplay);
                CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession);
            }
        }
        if (oldDisp) {
            oldDisp = nil;
            usleep(180000);
        }
    }
}

uint32_t sr_mac_create_virtual_display(int logW, int logH, int refreshHz, int hiDPI, int mirror, uint32_t origDispID) {
    @autoreleasepool {
        Class descCls = NSClassFromString(@"CGVirtualDisplayDescriptor");
        Class modeCls = NSClassFromString(@"CGVirtualDisplayMode");
        Class settingsCls = NSClassFromString(@"CGVirtualDisplaySettings");
        Class dispCls = NSClassFromString(@"CGVirtualDisplay");
        if (!descCls || !modeCls || !settingsCls || !dispCls) {
            NSLog(@"native-remote: CGVirtualDisplay classes unavailable on this macOS version");
            return 0;
        }

        if (logW < 1024) logW = 1440;
        if (logH < 640) logH = 900;
        if (hiDPI) {
            if (logW > 1920) logW = 1920;
            if (logH > 1200) logH = 1200;
        } else {
            if (logW > 3840) logW = 3840;
            if (logH > 2160) logH = 2160;
        }
        logW = (logW / 2) * 2;
        logH = (logH / 2) * 2;
        double hz = (refreshHz >= 30 && refreshHz <= 120) ? (double)refreshHz : 60.0;
        unsigned int scale = hiDPI ? 2u : 1u;
        unsigned int physW = (unsigned int)logW * scale;
        unsigned int physH = (unsigned int)logH * scale;

        // Clean up any existing virtual display first
        sr_mac_destroy_virtual_display();

        id<SRCGVirtualDisplayDescriptor> desc = [[descCls alloc] init];
        if (!desc) return 0;
        desc.name = @"灵域 Retina 超级屏";
        desc.maxPixelsWide = physW;
        desc.maxPixelsHigh = physH;
        // ~220 PPI Retina physical dimensions so macOS automatically favors crisp HiDPI scaling
        desc.sizeInMillimeters = CGSizeMake((double)physW / 220.0 * 25.4, (double)physH / 220.0 * 25.4);
        desc.vendorID = 0x5352;
        desc.productID = 0x5252;
        desc.serialNum = 0x0001;
        desc.redPrimary = CGPointMake(0.64, 0.33);
        desc.greenPrimary = CGPointMake(0.30, 0.60);
        desc.bluePrimary = CGPointMake(0.15, 0.06);
        desc.whitePoint = CGPointMake(0.3127, 0.3290);
        desc.queue = dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0);
        desc.terminationHandler = ^(id disp, NSError *err) {
            (void)disp;
            NSLog(@"native-remote: CGVirtualDisplay terminated: %@", err ? err.localizedDescription : @"ok");
        };

        id<SRCGVirtualDisplay> vdisp = [[dispCls alloc] initWithDescriptor:desc];
        if (!vdisp) {
            NSLog(@"native-remote: CGVirtualDisplay initWithDescriptor returned nil");
            return 0;
        }

        id<SRCGVirtualDisplaySettings> settings = [[settingsCls alloc] init];
        settings.hiDPI = hiDPI ? 1u : 0u;
        NSMutableArray *modes = [NSMutableArray array];
        id primaryMode = [[modeCls alloc] initWithWidth:(unsigned int)logW height:(unsigned int)logH refreshRate:hz];
        if (primaryMode) [modes addObject:primaryMode];
        // Include a secondary standard HiDPI fallback mode if smaller than primary
        if (logW > 1440 && logH > 900) {
            id m2 = [[modeCls alloc] initWithWidth:1440 height:900 refreshRate:hz];
            if (m2) [modes addObject:m2];
        }
        settings.modes = modes;

        if (![vdisp applySettings:settings]) {
            NSLog(@"native-remote: CGVirtualDisplay applySettings failed");
            return 0;
        }

        CGDirectDisplayID vid = vdisp.displayID;
        if (vid == 0) {
            NSLog(@"native-remote: CGVirtualDisplay displayID == 0");
            return 0;
        }

        // Wait up to 900ms for WindowServer to activate the new virtual display
        BOOL ready = NO;
        for (int i = 0; i < 22; i++) {
            if (srMacIsDisplayActive(vid)) {
                ready = YES;
                break;
            }
            usleep(40000);
        }
        if (!ready) {
            NSLog(@"native-remote: CGVirtualDisplay %u did not become active in time", vid);
            return 0;
        }

        // Optionally mirror the original 1x/headless display onto this 2x virtual display so all
        // existing windows on a headless Mac mini render immediately in crisp Retina 2x in place!
        CGDirectDisplayID mirroredOrig = 0;
        if (mirror) {
            CGDirectDisplayID targetOrig = origDispID;
            if (targetOrig == 0 || targetOrig == vid) {
                CGDirectDisplayID ids[16];
                uint32_t cnt = 0;
                if (CGGetActiveDisplayList(16, ids, &cnt) == kCGErrorSuccess) {
                    for (uint32_t i = 0; i < cnt; i++) {
                        if (ids[i] != vid) {
                            targetOrig = ids[i];
                            break;
                        }
                    }
                }
            }
            if (targetOrig != 0 && targetOrig != vid && srMacIsDisplayActive(targetOrig)) {
                CGDisplayConfigRef cfg = NULL;
                if (CGBeginDisplayConfiguration(&cfg) == kCGErrorSuccess && cfg) {
                    if (CGConfigureDisplayMirrorOfDisplay(cfg, targetOrig, vid) == kCGErrorSuccess) {
                        if (CGCompleteDisplayConfiguration(cfg, kCGConfigureForSession) == kCGErrorSuccess) {
                            mirroredOrig = targetOrig;
                            usleep(180000);
                        }
                    } else {
                        CGCancelDisplayConfiguration(cfg);
                    }
                }
            }
        }

        pthread_mutex_lock(&gMacVirtLock);
        gMacVirtualDisplay = vdisp;
        gMacVirtualDisplayID = vid;
        gMacVirtMirroredOrigID = mirroredOrig;
        pthread_mutex_unlock(&gMacVirtLock);

        NSLog(@"native-remote: created Retina virtual display id=%u (%dx%d hiDPI=%d mirroredOrig=%u)",
              vid, logW, logH, hiDPI, mirroredOrig);
        return (uint32_t)vid;
    }
}

static void srMacRefreshDisplayNamesOnMain(void) {
    NSMutableDictionary<NSNumber *, NSString *> *map = [NSMutableDictionary dictionary];
    for (NSScreen *scr in [NSScreen screens]) {
        NSNumber *num = scr.deviceDescription[@"NSScreenNumber"];
        if (num) {
            NSString *lname = nil;
            if (@available(macOS 10.15, *)) {
                lname = scr.localizedName;
            }
            if (lname && lname.length > 0) {
                map[num] = lname;
            }
        }
    }
    pthread_mutex_lock(&gMacDispNameLock);
    gMacDispNames = [map copy];
    pthread_mutex_unlock(&gMacDispNameLock);
}

static char *sr_copy_json(id obj) {
    if (!obj) return strdup("[]");
    NSData *data = [NSJSONSerialization dataWithJSONObject:obj options:0 error:nil];
    if (!data) return strdup("[]");
    NSString *str = [[NSString alloc] initWithData:data encoding:NSUTF8StringEncoding];
    if (!str) return strdup("[]");
    return strdup([str UTF8String]);
}

char *sr_mac_list_displays_json(void) {
    @autoreleasepool {
        // Never touch AppKit [NSScreen screens] from background Go threads: refresh cache asynchronously on main thread
        if ([NSThread isMainThread]) {
            srMacRefreshDisplayNamesOnMain();
        } else {
            dispatch_async(dispatch_get_main_queue(), ^{
                srMacRefreshDisplayNamesOnMain();
            });
        }
        pthread_mutex_lock(&gMacDispNameLock);
        NSDictionary<NSNumber *, NSString *> *cachedNames = gMacDispNames;
        pthread_mutex_unlock(&gMacDispNameLock);

        CGDirectDisplayID ids[16];
        uint32_t count = 0;
        if (CGGetActiveDisplayList(16, ids, &count) != kCGErrorSuccess || count == 0) {
            return strdup("[]");
        }
        CGDirectDisplayID mainID = CGMainDisplayID();
        pthread_mutex_lock(&gMacVirtLock);
        CGDirectDisplayID virtID = gMacVirtualDisplayID;
        pthread_mutex_unlock(&gMacVirtLock);
        NSMutableArray *arr = [NSMutableArray arrayWithCapacity:count];
        for (uint32_t i = 0; i < count; i++) {
            CGDirectDisplayID did = ids[i];
            CGRect bounds = CGDisplayBounds(did);
            CGDisplayModeRef mode = CGDisplayCopyDisplayMode(did);
            size_t pw = mode ? CGDisplayModeGetPixelWidth(mode) : (size_t)bounds.size.width;
            size_t ph = mode ? CGDisplayModeGetPixelHeight(mode) : (size_t)bounds.size.height;
            double hz = mode ? CGDisplayModeGetRefreshRate(mode) : 60.0;
            if (mode) CGDisplayModeRelease(mode);
            if (hz < 1.0) hz = 60.0;
            double scale = (bounds.size.width > 0) ? ((double)pw / (double)bounds.size.width) : 1.0;
            if (scale < 1.0) scale = 1.0;

            BOOL isVirt = (virtID != 0 && did == virtID);
            NSString *name = isVirt ? @"灵域 Retina 超级屏" : cachedNames[@(did)];
            if (!name || name.length == 0) {
                name = (did == mainID) ? @"主显示器" : [NSString stringWithFormat:@"显示器 %u", i + 1];
            }
            [arr addObject:@{
                @"id": [NSString stringWithFormat:@"%u", did],
                @"name": name,
                @"width": @((int)pw),
                @"height": @((int)ph),
                @"logWidth": @((int)bounds.size.width),
                @"logHeight": @((int)bounds.size.height),
                @"scale": @(scale),
                @"refreshHz": @((int)llround(hz)),
                @"isPrimary": @(did == mainID),
                @"isVirtual": @(isVirt),
                @"x": @((int)bounds.origin.x),
                @"y": @((int)bounds.origin.y),
            }];
        }
        return sr_copy_json(arr);
    }
}

char *sr_mac_list_modes_json(uint32_t displayID) {
    @autoreleasepool {
        if (displayID == 0) displayID = CGMainDisplayID();
        NSDictionary *opts = @{(__bridge NSString *)kCGDisplayShowDuplicateLowResolutionModes: @YES};
        CFArrayRef modes = CGDisplayCopyAllDisplayModes(displayID, (__bridge CFDictionaryRef)opts);
        if (!modes) return strdup("[]");
        CFIndex n = CFArrayGetCount(modes);
        NSMutableArray *arr = [NSMutableArray array];
        NSMutableSet *seen = [NSMutableSet set];
        for (CFIndex i = 0; i < n; i++) {
            CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(modes, i);
            size_t w = CGDisplayModeGetWidth(m);
            size_t h = CGDisplayModeGetHeight(m);
            size_t pw = CGDisplayModeGetPixelWidth(m);
            double hz = CGDisplayModeGetRefreshRate(m);
            if (hz < 1.0) hz = 60.0;
            BOOL hiDPI = (pw > w);
            if (w < 800 || h < 600) continue;
            NSString *key = [NSString stringWithFormat:@"%zux%zu@%d_%d", w, h, (int)llround(hz), hiDPI ? 1 : 0];
            if ([seen containsObject:key]) continue;
            [seen addObject:key];
            [arr addObject:@{
                @"width": @((int)w),
                @"height": @((int)h),
                @"refreshHz": @((int)llround(hz)),
                @"hiDPI": @(hiDPI),
            }];
        }
        CFRelease(modes);
        return sr_copy_json(arr);
    }
}

int sr_mac_set_display_mode(uint32_t displayID, int width, int height, int refreshHz, int hiDPI) {
    @autoreleasepool {
        if (displayID == 0) displayID = CGMainDisplayID();
        NSDictionary *opts = @{(__bridge NSString *)kCGDisplayShowDuplicateLowResolutionModes: @YES};
        CFArrayRef modes = CGDisplayCopyAllDisplayModes(displayID, (__bridge CFDictionaryRef)opts);
        if (!modes) return -1;
        CFIndex n = CFArrayGetCount(modes);
        CGDisplayModeRef best = NULL;
        int bestScore = -1;
        for (CFIndex i = 0; i < n; i++) {
            CGDisplayModeRef m = (CGDisplayModeRef)CFArrayGetValueAtIndex(modes, i);
            int w = (int)CGDisplayModeGetWidth(m);
            int h = (int)CGDisplayModeGetHeight(m);
            int pw = (int)CGDisplayModeGetPixelWidth(m);
            int ph = (int)CGDisplayModeGetPixelHeight(m);
            double hz = CGDisplayModeGetRefreshRate(m);
            if (hz < 1.0) hz = 60.0;
            BOOL mHiDPI = (pw > w);
            BOOL logMatch = (w == width && h == height);
            BOOL pixMatch = (pw == width && ph == height);
            if (!logMatch && !pixMatch) continue;
            // Strictly prefer exact logical resolution match over incidental physical pixel match
            int score = logMatch ? 20 : 10;
            if ((hiDPI != 0) == mHiDPI) score += 5;
            if (refreshHz > 0 && abs((int)llround(hz) - refreshHz) <= 2) score += 3;
            if (score > bestScore) {
                bestScore = score;
                best = m;
            }
        }
        int rc = -2;
        if (best) {
            CGError err = CGDisplaySetDisplayMode(displayID, best, NULL);
            rc = (err == kCGErrorSuccess) ? 0 : (int)err;
        }
        CFRelease(modes);
        return rc;
    }
}

// ==================== Hardware ScreenCaptureKit + VideoToolbox H.264 ====================

@interface SRMacCapturer : NSObject <SCStreamOutput, SCStreamDelegate>
@property (strong) SCStream *stream API_AVAILABLE(macos(12.3));
@property (assign) VTCompressionSessionRef vtSession;
@property (assign) int vtCodec; // 1=H264, 4=H265
@property (assign) uint32_t displayID;
@property (assign) int fps;
@property (assign) int maxMbps;
@property (assign) int bitrateKbps;
@property (assign) int codec; // 1=H264, 2=JPEG, 4=H265
@property (assign) int jpegQuality;
@property (assign) int capW;
@property (assign) int capH;
@property (assign) int maxW;
@property (assign) int maxH;
@property (assign) BOOL forceNextKey;
@property (assign) BOOL active;
@property (assign) BOOL audioEnabled;
@property (assign) BOOL audioCaptureActive;
@property (assign) uint64_t restartGen;
@property (assign) int restartAttempts;
@property (assign) CVPixelBufferRef lastPB;
@property (strong) CIContext *ciCtx;
@end

static SRMacCapturer *gCapturer = nil;
// 编码策略参数由 Go 侧单一来源下发（native_remote_encoder_policy.go），这里的初值只是 Go 未调用时的兜底，
// 须与 remoteStartMbpsCap / remoteKeyFrameIntervalSec 保持一致。
static int gSRStartMbpsCap = 6;
static int gSRKeyIntervalSec = 10;

// sr_mac_set_encoder_policy 在开始采集前由 Go 调用；非法值忽略，保留兜底值。
void sr_mac_set_encoder_policy(int startMbpsCap, int keyIntervalSec) {
    if (startMbpsCap > 0) gSRStartMbpsCap = startMbpsCap;
    if (keyIntervalSec > 0) gSRKeyIntervalSec = keyIntervalSec;
}
static volatile int gMacAudioEnabled = 0;
static volatile int gMacHEVCUnavailable = 0;
static volatile int gMacHEVCConsecFails = 0;

int sr_mac_supports_hevc(void) {
    if (gMacHEVCUnavailable) return 0;
    static int supported = 0;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        @autoreleasepool {
            NSMutableDictionary *spec = [NSMutableDictionary dictionaryWithDictionary:@{
                (__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: @YES,
                (__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: @YES,
            }];
            VTCompressionSessionRef probe = NULL;
            OSStatus st = VTCompressionSessionCreate(
                kCFAllocatorDefault,
                1280, 720,
                kCMVideoCodecType_HEVC,
                (__bridge CFDictionaryRef)spec,
                NULL,
                NULL,
                NULL,
                NULL,
                &probe
            );
            if (st == noErr && probe) {
                supported = 1;
                VTCompressionSessionInvalidate(probe);
                CFRelease(probe);
            }
        }
    });
    return gMacHEVCUnavailable ? 0 : supported;
}

static void srVTOutputCallback(void *outputCallbackRefCon,
                               void *sourceFrameRefCon,
                               OSStatus status,
                               VTEncodeInfoFlags infoFlags,
                               CMSampleBufferRef sampleBuffer) {
    (void)sourceFrameRefCon;
    (void)infoFlags;
    if (status != noErr || !sampleBuffer || !CMSampleBufferDataIsReady(sampleBuffer)) return;
    @autoreleasepool {
        SRMacCapturer *cap = (__bridge SRMacCapturer *)outputCallbackRefCon;
        if (!cap || !cap.active) return;

        BOOL isKey = YES;
        CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
        if (attachments && CFArrayGetCount(attachments) > 0) {
            CFDictionaryRef dict = (CFDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
            if (dict && CFDictionaryContainsKey(dict, kCMSampleAttachmentKey_NotSync)) {
                CFBooleanRef notSync = (CFBooleanRef)CFDictionaryGetValue(dict, kCMSampleAttachmentKey_NotSync);
                if (notSync && CFBooleanGetValue(notSync)) {
                    isKey = NO;
                }
            }
        }

        NSMutableData *annexB = [NSMutableData dataWithCapacity:65536];
        static const uint8_t startCode[4] = {0x00, 0x00, 0x00, 0x01};

        CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sampleBuffer);
        int w = cap.capW, h = cap.capH;
        BOOL isHEVC = (cap.vtCodec == 4);
        int nalLenSize = 4;
        if (fmt) {
            CMVideoDimensions dims = CMVideoFormatDescriptionGetDimensions(fmt);
            if (dims.width > 0 && dims.height > 0) {
                w = dims.width;
                h = dims.height;
            }
            FourCharCode subType = CMFormatDescriptionGetMediaSubType(fmt);
            if (subType == kCMVideoCodecType_HEVC) {
                isHEVC = YES;
            } else if (subType == kCMVideoCodecType_H264) {
                isHEVC = NO;
            }
            size_t paramCount = 0;
            int headerLen = 4;
            if (isHEVC) {
                if (@available(macOS 10.13, *)) {
                    if (CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, 0, NULL, NULL, &paramCount, &headerLen) == noErr &&
                        (headerLen == 1 || headerLen == 2 || headerLen == 4)) {
                        nalLenSize = headerLen;
                    }
                    if (isKey) {
                        for (size_t i = 0; i < paramCount; i++) {
                            const uint8_t *psPtr = NULL;
                            size_t psLen = 0;
                            if (CMVideoFormatDescriptionGetHEVCParameterSetAtIndex(fmt, i, &psPtr, &psLen, NULL, NULL) == noErr && psPtr && psLen > 0) {
                                [annexB appendBytes:startCode length:4];
                                [annexB appendBytes:psPtr length:psLen];
                            }
                        }
                    }
                }
            } else {
                if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, NULL, NULL, &paramCount, &headerLen) == noErr &&
                    (headerLen == 1 || headerLen == 2 || headerLen == 4)) {
                    nalLenSize = headerLen;
                }
                if (isKey) {
                    for (size_t i = 0; i < paramCount; i++) {
                        const uint8_t *psPtr = NULL;
                        size_t psLen = 0;
                        if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, i, &psPtr, &psLen, NULL, NULL) == noErr && psPtr && psLen > 0) {
                            [annexB appendBytes:startCode length:4];
                            [annexB appendBytes:psPtr length:psLen];
                        }
                    }
                }
            }
        }

        CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sampleBuffer);
        if (!block) return;
        size_t lenAtOffset = 0;
        size_t totalLen = 0;
        char *dataPtr = NULL;
        if (CMBlockBufferGetDataPointer(block, 0, &lenAtOffset, &totalLen, &dataPtr) != kCMBlockBufferNoErr || !dataPtr || totalLen == 0) {
            return;
        }
        // Handle non-contiguous CMBlockBuffers safely (common on large 4K IDR frames)
        char *contigCopy = NULL;
        const char *bufPtr = dataPtr;
        if (lenAtOffset < totalLen || !CMBlockBufferIsRangeContiguous(block, 0, totalLen)) {
            contigCopy = (char *)malloc(totalLen);
            if (!contigCopy) return;
            if (CMBlockBufferCopyDataBytes(block, 0, totalLen, contigCopy) != kCMBlockBufferNoErr) {
                free(contigCopy);
                return;
            }
            bufPtr = contigCopy;
        }

        size_t offset = 0;
        while (offset + (size_t)nalLenSize <= totalLen) {
            uint32_t naluLen = 0;
            for (int b = 0; b < nalLenSize; b++) {
                naluLen = (naluLen << 8) | (uint8_t)bufPtr[offset + (size_t)b];
            }
            offset += (size_t)nalLenSize;
            if (naluLen == 0 || offset + naluLen > totalLen) break;
            [annexB appendBytes:startCode length:4];
            [annexB appendBytes:(bufPtr + offset) length:naluLen];
            offset += naluLen;
        }
        if (contigCopy) free(contigCopy);

        if (annexB.length > 0) {
            CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
            uint64_t ptsUs = 0;
            if (CMTIME_IS_VALID(pts) && pts.timescale > 0) {
                ptsUs = (uint64_t)((double)pts.value * 1000000.0 / (double)pts.timescale);
            }
            srMacOnEncodedFrame(isHEVC ? 4 : 1, isKey ? 1 : 0, w, h, ptsUs, annexB.bytes, (int)annexB.length);
        }
    }
}

@implementation SRMacCapturer

- (void)teardownVT {
    if (self.vtSession) {
        VTCompressionSessionCompleteFrames(self.vtSession, kCMTimeInvalid);
        VTCompressionSessionInvalidate(self.vtSession);
        CFRelease(self.vtSession);
        self.vtSession = NULL;
    }
    self.vtCodec = 0;
}

- (BOOL)ensureVTForWidth:(int)w height:(int)h wantCodec:(int)wantCodec {
    int targetCodec = (wantCodec == 4 && !gMacHEVCUnavailable) ? 4 : 1;
    if (self.vtSession && self.capW == w && self.capH == h && self.vtCodec == targetCodec) {
        return YES;
    }
    [self teardownVT];
    self.capW = w;
    self.capH = h;

    BOOL useHEVC = (targetCodec == 4);
    NSMutableDictionary *encoderSpec = [NSMutableDictionary dictionaryWithDictionary:@{
        (__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: @YES,
    }];
    if (useHEVC) {
        encoderSpec[(__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder] = @YES;
    }
    if (@available(macOS 11.3, *)) {
        encoderSpec[(__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = @YES;
    }
    OSStatus st = VTCompressionSessionCreate(
        kCFAllocatorDefault,
        w, h,
        useHEVC ? kCMVideoCodecType_HEVC : kCMVideoCodecType_H264,
        (__bridge CFDictionaryRef)encoderSpec,
        NULL,
        NULL,
        srVTOutputCallback,
        (__bridge void *)self,
        &_vtSession
    );
    // If hardware HEVC rejected EnableLowLatencyRateControl (e.g. older Intel Macs), retry HEVC without it first
    if ((st != noErr || !self.vtSession) && useHEVC) {
        if (@available(macOS 11.3, *)) {
            [encoderSpec removeObjectForKey:(__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl];
            st = VTCompressionSessionCreate(
                kCFAllocatorDefault,
                w, h,
                kCMVideoCodecType_HEVC,
                (__bridge CFDictionaryRef)encoderSpec,
                NULL,
                NULL,
                srVTOutputCallback,
                (__bridge void *)self,
                &_vtSession
            );
        }
    }
    if ((st != noErr || !self.vtSession) && useHEVC) {
        // Permanently mark HEVC unavailable so we never thrash recreating sessions every frame
        gMacHEVCUnavailable = 1;
        useHEVC = NO;
        targetCodec = 1;
        self.codec = 1;
        [encoderSpec removeObjectForKey:(__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder];
        if (@available(macOS 11.3, *)) {
            encoderSpec[(__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = @YES;
        }
        st = VTCompressionSessionCreate(
            kCFAllocatorDefault,
            w, h,
            kCMVideoCodecType_H264,
            (__bridge CFDictionaryRef)encoderSpec,
            NULL,
            NULL,
            srVTOutputCallback,
            (__bridge void *)self,
            &_vtSession
        );
    }
    if ((st != noErr || !self.vtSession) && !useHEVC) {
        if (@available(macOS 11.3, *)) {
            [encoderSpec removeObjectForKey:(__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl];
            st = VTCompressionSessionCreate(
                kCFAllocatorDefault,
                w, h,
                kCMVideoCodecType_H264,
                (__bridge CFDictionaryRef)encoderSpec,
                NULL,
                NULL,
                srVTOutputCallback,
                (__bridge void *)self,
                &_vtSession
            );
        }
    }
    if (st != noErr || !self.vtSession) {
        return NO;
    }
    self.vtCodec = targetCodec;
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_MaxFrameDelayCount, (__bridge CFNumberRef)@(0));
    if (useHEVC) {
        if (@available(macOS 10.13, *)) {
            VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_HEVC_Main_AutoLevel);
        }
    } else {
        VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Main_AutoLevel);
        VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_H264EntropyMode, kVTH264EntropyMode_CABAC);
    }
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_Quality, (__bridge CFNumberRef)@(0.90));
    [self applyVTRateLimits];
    VTCompressionSessionPrepareToEncodeFrames(self.vtSession);
    self.forceNextKey = YES;
    return YES;
}

- (void)applyVTRateLimits {
    if (!self.vtSession) return;
    int fps = self.fps > 0 ? self.fps : 60;
    int kbps = self.bitrateKbps;
    if (kbps <= 0) {
        int mbps = self.maxMbps > 0 ? self.maxMbps : 12;
        kbps = mbps * 1000;
    }
    if (kbps < 1000) kbps = 1000;
    if (kbps > 40000) kbps = 40000;
    int bitrate = kbps * 1000;
    // 周期关键帧只做兜底，间隔由 Go 侧 remoteKeyFrameIntervalSec 下发（sr_mac_set_encoder_policy）。
    int keyInt = fps * gSRKeyIntervalSec;
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFNumberRef)@(fps));
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFNumberRef)@(keyInt));
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFNumberRef)@((double)gSRKeyIntervalSec));
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_AverageBitRate, (__bridge CFNumberRef)@(bitrate));
    NSArray *limits = @[@((int)(bitrate / 8 * 1.4)), @(1.0)];
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFArrayRef)limits);
}

- (void)encodeJPEGFromPixelBuffer:(CVImageBufferRef)pb ptsUs:(uint64_t)ptsUs {
    if (!self.ciCtx) {
        self.ciCtx = [CIContext contextWithOptions:@{kCIContextUseSoftwareRenderer: @NO}];
    }
    int w = (int)CVPixelBufferGetWidth(pb);
    int h = (int)CVPixelBufferGetHeight(pb);
    CIImage *ci = [CIImage imageWithCVPixelBuffer:pb];
    CGImageRef cg = [self.ciCtx createCGImage:ci fromRect:CGRectMake(0, 0, w, h)];
    if (!cg) return;

    NSMutableData *jpg = [NSMutableData dataWithCapacity:131072];
    NSString *uti = @"public.jpeg";
    if (@available(macOS 11.0, *)) {
        uti = UTTypeJPEG.identifier;
    }
    CGImageDestinationRef dest = CGImageDestinationCreateWithData((__bridge CFMutableDataRef)jpg, (__bridge CFStringRef)uti, 1, NULL);
    if (dest) {
        double q = (double)(self.jpegQuality > 0 ? self.jpegQuality : 82) / 100.0;
        if (q < 0.45) q = 0.45;
        if (q > 0.95) q = 0.95;
        NSDictionary *props = @{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(q)};
        CGImageDestinationAddImage(dest, cg, (__bridge CFDictionaryRef)props);
        if (CGImageDestinationFinalize(dest) && jpg.length > 0) {
            srMacOnEncodedFrame(2, 1, w, h, ptsUs, jpg.bytes, (int)jpg.length);
        }
        CFRelease(dest);
    }
    CGImageRelease(cg);
}

- (void)handleAudioSampleBuffer:(CMSampleBufferRef)sampleBuffer {
    if (!self.active || !self.audioEnabled || !sampleBuffer || !CMSampleBufferDataIsReady(sampleBuffer)) return;
    CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sampleBuffer);
    if (!fmt) return;
    const AudioStreamBasicDescription *asbd = CMAudioFormatDescriptionGetStreamBasicDescription(fmt);
    if (!asbd || asbd->mSampleRate <= 0 || asbd->mChannelsPerFrame == 0) return;

    int sampleRate = (int)llround(asbd->mSampleRate);
    int channels = (int)asbd->mChannelsPerFrame;
    if (channels > 2) channels = 2;
    BOOL isFloat = (asbd->mFormatFlags & kAudioFormatFlagIsFloat) != 0;
    BOOL isNonInterleaved = (asbd->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
    if (!isFloat) return;

    CMBlockBufferRef blockBuf = NULL;
    size_t sizeNeeded = 0;
    OSStatus sizeSt = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sampleBuffer,
        &sizeNeeded,
        NULL,
        0,
        NULL,
        NULL,
        0,
        NULL
    );
    if (sizeSt != noErr || sizeNeeded < sizeof(AudioBufferList) || sizeNeeded > 4096) {
        return;
    }

    _Alignas(AudioBufferList) uint8_t stackStorage[sizeof(AudioBufferList) + sizeof(AudioBuffer) * 8];
    void *heapStorage = NULL;
    AudioBufferList *abl = (AudioBufferList *)stackStorage;
    size_t ablCap = sizeof(stackStorage);
    if (sizeNeeded > sizeof(stackStorage)) {
        heapStorage = malloc(sizeNeeded);
        if (!heapStorage) return;
        abl = (AudioBufferList *)heapStorage;
        ablCap = sizeNeeded;
    }

    OSStatus st = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
        sampleBuffer,
        NULL,
        abl,
        ablCap,
        kCFAllocatorDefault,
        kCFAllocatorDefault,
        kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment,
        &blockBuf
    );
    if (st != noErr || abl->mNumberBuffers == 0) {
        if (blockBuf) CFRelease(blockBuf);
        if (heapStorage) free(heapStorage);
        return;
    }

    if (!isNonInterleaved) {
        int rawCh = (int)asbd->mChannelsPerFrame;
        const float *src = (const float *)abl->mBuffers[0].mData;
        int totalFloats = (int)(abl->mBuffers[0].mDataByteSize / sizeof(float));
        if (src && totalFloats > 0) {
            if (rawCh == channels) {
                srMacOnAudioPCM(sampleRate, channels, src, totalFloats);
            } else if (rawCh > 2) {
                int frames = totalFloats / rawCh;
                float *down = (float *)malloc(sizeof(float) * (size_t)(frames * 2));
                if (down) {
                    for (int i = 0; i < frames; i++) {
                        float l = src[i * rawCh];
                        float r = src[i * rawCh + 1];
                        if (rawCh >= 6) {
                            float c = src[i * rawCh + 2] * 0.70710678f;
                            l = (l + c) * 0.75f;
                            r = (r + c) * 0.75f;
                        }
                        down[i * 2] = l;
                        down[i * 2 + 1] = r;
                    }
                    srMacOnAudioPCM(sampleRate, 2, down, frames * 2);
                    free(down);
                }
            }
        }
    } else {
        // Non-interleaved planar float32 (ScreenCaptureKit standard layout): interleave L/R safely
        const float *ch0 = (const float *)abl->mBuffers[0].mData;
        int frames = (int)(abl->mBuffers[0].mDataByteSize / sizeof(float));
        const float *ch1 = ch0;
        if (abl->mNumberBuffers >= 2 && abl->mBuffers[1].mData) {
            int frames1 = (int)(abl->mBuffers[1].mDataByteSize / sizeof(float));
            if (frames1 < frames) frames = frames1;
            ch1 = (const float *)abl->mBuffers[1].mData;
        }
        if (ch0 && frames > 0) {
            float *interleaved = (float *)malloc(sizeof(float) * (size_t)(frames * 2));
            if (interleaved) {
                for (int i = 0; i < frames; i++) {
                    interleaved[i * 2] = ch0[i];
                    interleaved[i * 2 + 1] = ch1[i];
                }
                srMacOnAudioPCM(sampleRate, 2, interleaved, frames * 2);
                free(interleaved);
            }
        }
    }

    if (blockBuf) CFRelease(blockBuf);
    if (heapStorage) free(heapStorage);
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type API_AVAILABLE(macos(12.3)) {
    (void)stream;
    if (!self.active || !sampleBuffer) return;

    if (@available(macOS 13.0, *)) {
        if (type == SCStreamOutputTypeAudio) {
            [self handleAudioSampleBuffer:sampleBuffer];
            return;
        }
    }
    if (type != SCStreamOutputTypeScreen) return;

    // SCFrameStatusIdle already drops unchanged frames cleanly at the compositor level without freezing cursor movement
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
    if (attachments && CFArrayGetCount(attachments) > 0) {
        CFDictionaryRef dict = (CFDictionaryRef)CFArrayGetValueAtIndex(attachments, 0);
        NSNumber *statusNum = (__bridge NSNumber *)CFDictionaryGetValue(dict, (__bridge const void *)SCStreamFrameInfoStatus);
        if (statusNum && statusNum.integerValue != SCFrameStatusComplete) {
            return;
        }
    }

    CVImageBufferRef pb = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!pb) return;
    int w = (int)CVPixelBufferGetWidth(pb);
    int h = (int)CVPixelBufferGetHeight(pb);
    if (w <= 0 || h <= 0) return;

    // Cache latest pixel buffer on srFrameQueue so codec switches (e.g. H.264 -> JPEG)
    // and keyframe requests on a static macOS desktop immediately emit a fresh frame.
    if (self.lastPB != pb) {
        if (self.lastPB) CVPixelBufferRelease(self.lastPB);
        self.lastPB = CVPixelBufferRetain(pb);
    }

    CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
    uint64_t ptsUs = 0;
    if (CMTIME_IS_VALID(pts) && pts.timescale > 0) {
        ptsUs = (uint64_t)((double)pts.value * 1000000.0 / (double)pts.timescale);
    }

    [self encodePixelBuffer:pb pts:pts ptsUs:ptsUs];
}

- (void)encodePixelBuffer:(CVImageBufferRef)pb pts:(CMTime)pts ptsUs:(uint64_t)ptsUs {
    if (!self.active || !pb) return;
    int w = (int)CVPixelBufferGetWidth(pb);
    int h = (int)CVPixelBufferGetHeight(pb);
    if (w <= 0 || h <= 0) return;
    int curCodec = self.codec;
    if (curCodec == 1 || curCodec == 4) {
        if ([self ensureVTForWidth:w height:h wantCodec:curCodec]) {
            NSDictionary *frameProps = nil;
            if (self.forceNextKey) {
                self.forceNextKey = NO;
                frameProps = @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES};
            }
            CMTime dur = CMTimeMake(1, self.fps > 0 ? self.fps : 60);
            OSStatus encSt = VTCompressionSessionEncodeFrame(self.vtSession, pb, pts, dur, (__bridge CFDictionaryRef)frameProps, NULL, NULL);
            if (encSt == noErr) {
                gMacHEVCConsecFails = 0;
                return;
            }
            // Recover automatically from transient kVTInvalidSessionErr after display sleep / GPU reset:
            // retry recreating the SAME codec once before permanently blacklisting HEVC!
            int failedCodec = self.vtCodec;
            [self teardownVT];
            if (failedCodec == 4 && [self ensureVTForWidth:w height:h wantCodec:4]) {
                self.forceNextKey = NO;
                NSDictionary *keyProps = @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES};
                if (VTCompressionSessionEncodeFrame(self.vtSession, pb, pts, dur, (__bridge CFDictionaryRef)keyProps, NULL, NULL) == noErr) {
                    gMacHEVCConsecFails = 0;
                    return;
                }
                [self teardownVT];
                gMacHEVCConsecFails++;
                if (gMacHEVCConsecFails >= 2) {
                    gMacHEVCUnavailable = 1;
                }
                self.codec = 1;
                curCodec = 1;
            } else if (failedCodec == 4) {
                gMacHEVCConsecFails++;
                if (gMacHEVCConsecFails >= 2) {
                    gMacHEVCUnavailable = 1;
                }
                self.codec = 1;
                curCodec = 1;
            }
            if ([self ensureVTForWidth:w height:h wantCodec:curCodec]) {
                self.forceNextKey = NO;
                NSDictionary *keyProps = @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES};
                if (VTCompressionSessionEncodeFrame(self.vtSession, pb, pts, dur, (__bridge CFDictionaryRef)keyProps, NULL, NULL) == noErr) {
                    return;
                }
            }
        }
    }
    [self encodeJPEGFromPixelBuffer:pb ptsUs:ptsUs];
}

- (void)reemitLastFrameAsync {
    dispatch_async(srFrameQueue(), ^{
        if (!self.active || !self.lastPB) return;
        self.forceNextKey = YES;
        uint64_t nowUs = (uint64_t)(CACurrentMediaTime() * 1000000.0);
        CMTime pts = CMTimeMake((int64_t)nowUs, 1000000);
        [self encodePixelBuffer:self.lastPB pts:pts ptsUs:nowUs];
    });
}

- (int)startStreamLocked API_AVAILABLE(macos(12.3)) {
    __block SCDisplay *target = nil;
    NSSet<NSNumber *> *shieldIDs = srMacPrivacyWindowIDs();
    NSMutableArray<SCWindow *> *excluded = [NSMutableArray array];
    __block NSError *contentErr = nil;
    dispatch_semaphore_t contentSem = dispatch_semaphore_create(0);
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent * _Nullable content, NSError * _Nullable err) {
        contentErr = err;
        if (!err && content && content.displays.count > 0) {
            for (SCWindow *window in content.windows) {
                if ([shieldIDs containsObject:@(window.windowID)]) [excluded addObject:window];
            }
            for (SCDisplay *d in content.displays) {
                if (d.displayID == self.displayID) {
                    target = d;
                    break;
                }
            }
            if (!target) target = content.displays.firstObject;
        }
        dispatch_semaphore_signal(contentSem);
    }];
    if (dispatch_semaphore_wait(contentSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(5 * NSEC_PER_SEC))) != 0) {
        NSLog(@"native-remote: SCShareableContent timed out after 5s");
        return -4;
    }
    if (contentErr || !target) {
        NSLog(@"native-remote: SCShareableContent failed: %@", contentErr ? contentErr.localizedDescription : @"no displays");
        return -1;
    }

    // Run SCStream startCapture OUTSIDE SCShareableContent's completion handler:
    // on macOS 15/26, ScreenCaptureKit delivers both completion handlers on the same internal
    // XPC serial queue, so waiting on a semaphore inside getShareableContent's callback deadlocks!
    self.displayID = target.displayID;

    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(target.displayID);
    int pw = mode ? (int)CGDisplayModeGetPixelWidth(mode) : (int)target.width;
    int ph = mode ? (int)CGDisplayModeGetPixelHeight(mode) : (int)target.height;
    if (mode) CGDisplayModeRelease(mode);
    if (pw <= 0 || ph <= 0) { pw = (int)target.width; ph = (int)target.height; }

    if (pw > self.maxW || ph > self.maxH) {
        double rx = (double)self.maxW / (double)pw;
        double ry = (double)self.maxH / (double)ph;
        double r = rx < ry ? rx : ry;
        pw = (int)(pw * r);
        ph = (int)(ph * r);
    }
    pw = (pw / 2) * 2;
    ph = (ph / 2) * 2;
    if (pw < 320) pw = 320;
    if (ph < 240) ph = 240;
    self.capW = pw;
    self.capH = ph;

    // 遮罩不可识别时拒绝开始采集，交给上层回收窗口。
    if (excluded.count != shieldIDs.count) return -5;
    SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:target excludingWindows:excluded];
    // Restart attempts (scheduleRestartLocked) run with active=YES and must keep it on failure,
    // otherwise the next retry bails out on !self.active and auto-recovery silently stops.
    BOOL prevActive = self.active;

    BOOL (^tryStartStream)(BOOL) = ^BOOL(BOOL withAudio) {
        SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
        cfg.width = (size_t)pw;
        cfg.height = (size_t)ph;
        cfg.minimumFrameInterval = CMTimeMake(1, self.fps);
        cfg.pixelFormat = kCVPixelFormatType_32BGRA;
        cfg.showsCursor = YES;
        cfg.queueDepth = 4;
        if (@available(macOS 13.0, *)) {
            cfg.capturesAudio = withAudio;
            cfg.excludesCurrentProcessAudio = YES;
            if (withAudio) {
                cfg.sampleRate = 48000;
                cfg.channelCount = 2;
            }
        }

        SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:self];
        NSError *addErr = nil;
        [stream addStreamOutput:self type:SCStreamOutputTypeScreen sampleHandlerQueue:srFrameQueue() error:&addErr];
        if (addErr) {
            NSLog(@"native-remote: addStreamOutput(screen) failed: %@", addErr.localizedDescription);
            return NO;
        }
        if (withAudio) {
            if (@available(macOS 13.0, *)) {
                NSError *audioAddErr = nil;
                [stream addStreamOutput:self type:SCStreamOutputTypeAudio sampleHandlerQueue:srAudioQueue() error:&audioAddErr];
                if (audioAddErr) {
                    withAudio = NO;
                }
            } else {
                withAudio = NO;
            }
        }
        self.stream = stream;
        self.active = YES;
        self.audioCaptureActive = withAudio;

        __block BOOL started = NO;
        __block NSError *capStartErr = nil;
        dispatch_semaphore_t startSem = dispatch_semaphore_create(0);
        [stream startCaptureWithCompletionHandler:^(NSError * _Nullable startErr) {
            if (!startErr) {
                started = YES;
            } else {
                capStartErr = startErr;
                if (self.stream == stream) {
                    self.active = prevActive;
                    self.stream = nil;
                    self.audioCaptureActive = NO;
                }
            }
            dispatch_semaphore_signal(startSem);
        }];
        if (dispatch_semaphore_wait(startSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4 * NSEC_PER_SEC))) != 0) {
            NSLog(@"native-remote: SCStream startCapture(audio=%d) timed out after 4s", withAudio ? 1 : 0);
            if (self.stream == stream) {
                self.active = prevActive;
                self.stream = nil;
                self.audioCaptureActive = NO;
            }
            [stream stopCaptureWithCompletionHandler:nil];
            return NO;
        }
        if (!started && capStartErr) {
            NSLog(@"native-remote: SCStream startCapture(audio=%d) failed: %@ (code=%ld)", withAudio ? 1 : 0, capStartErr.localizedDescription, (long)capStartErr.code);
        }
        return started;
    };

    BOOL ok = NO;
    if (@available(macOS 13.0, *)) {
        if (self.audioEnabled) ok = tryStartStream(YES);
    }
    if (!ok) {
        ok = tryStartStream(NO);
    }
    if (!ok) {
        self.active = prevActive;
    }
    return ok ? 0 : -3;
}

- (void)scheduleRestartLocked {
    uint64_t gen = self.restartGen;
    int attempt = self.restartAttempts + 1;
    self.restartAttempts = attempt;
    double delaySec = attempt <= 3 ? 1.2 : 3.0;
    if (attempt > 20) return;
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(delaySec * NSEC_PER_SEC)), srCapQueue(), ^{
        if (!self.active || self.restartGen != gen || self.stream != nil) return;
        if ([self startStreamLocked] == 0) {
            self.restartAttempts = 0;
            self.forceNextKey = YES;
        } else {
            // Retry again if display is still asleep / locked
            [self scheduleRestartLocked];
        }
    });
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error API_AVAILABLE(macos(12.3)) {
    (void)error;
    // Auto-recover after macOS screen lock, display sleep/wake, or display hotplug instead of freezing forever
    dispatch_async(srCapQueue(), ^{
        if (!self.active || self.stream != stream) return;
        self.stream = nil;
        dispatch_sync(srFrameQueue(), ^{
            [self teardownVT];
        });
        [self scheduleRestartLocked];
    });
}

- (void)stopLocked {
    self.active = NO;
    self.restartGen++;
    self.restartAttempts = 0;
    if (@available(macOS 12.3, *)) {
        if (self.stream) {
            SCStream *s = self.stream;
            self.stream = nil;
            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            [s stopCaptureWithCompletionHandler:^(NSError * _Nullable err) {
                (void)err;
                dispatch_semaphore_signal(sem);
            }];
            dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(2 * NSEC_PER_SEC)));
        }
    }
    // Drain BOTH srFrameQueue and srAudioQueue before returning so no in-flight callback can race with restart/teardown.
    dispatch_sync(srFrameQueue(), ^{
        [self teardownVT];
        if (self.lastPB) {
            CVPixelBufferRelease(self.lastPB);
            self.lastPB = NULL;
        }
    });
    dispatch_sync(srAudioQueue(), ^{});
}

@end

int sr_mac_capture_start(uint32_t displayID, int fps, int maxMbps, int codec, int jpegQuality, int maxW, int maxH) {
    if (@available(macOS 12.3, *)) {
        __block int result = 0;
        uint32_t initDisp = (displayID == 0) ? CGMainDisplayID() : displayID;
        dispatch_sync(srCapQueue(), ^{
            if (!gCapturer) {
                gCapturer = [[SRMacCapturer alloc] init];
            }
            [gCapturer stopLocked];
            gCapturer.displayID = initDisp;
            gCapturer.fps = (fps > 0 && fps <= 120) ? fps : 60;
            gCapturer.maxMbps = (maxMbps > 0) ? maxMbps : 16;
            // 起步码率不超过 Go 侧 remoteStartMbpsCap，之后跟随 GCC 估计经 sr_mac_capture_set_bitrate 上调。
            gCapturer.bitrateKbps = MIN(gCapturer.maxMbps, gSRStartMbpsCap) * 1000;
            gCapturer.codec = (codec == 2) ? 2 : (codec == 4 ? 4 : 1);
            gCapturer.jpegQuality = (jpegQuality >= 45 && jpegQuality <= 95) ? jpegQuality : 84;
            gCapturer.maxW = maxW > 0 ? maxW : 3840;
            gCapturer.maxH = maxH > 0 ? maxH : 2160;
            gCapturer.forceNextKey = YES;
            gCapturer.audioEnabled = (gMacAudioEnabled != 0);
            gCapturer.audioCaptureActive = NO;
            result = [gCapturer startStreamLocked];
        });
        return result;
    }
    return -99;
}

void sr_mac_capture_update(int fps, int maxMbps, int codec, int jpegQuality, int maxW, int maxH) {
    dispatch_async(srCapQueue(), ^{
        if (!gCapturer || !gCapturer.active) return;
        SRMacCapturer *cap = gCapturer;
        __block BOOL streamCfgChanged = NO;
        __block int nextFPS = 60;
        __block int curCapW = 1920;
        __block int curCapH = 1080;
        // Mutate all encoder properties strictly on srFrameQueue to eliminate cross-queue TOCTOU races
        dispatch_sync(srFrameQueue(), ^{
            if (!cap.active) return;
            int clampedFps = fps;
            if (clampedFps > 120) clampedFps = 120;
            BOOL fpsChanged = (clampedFps > 0 && clampedFps != cap.fps);
            BOOL dimsChanged = (maxW > 0 && maxH > 0 && (maxW != cap.maxW || maxH != cap.maxH));
            BOOL codecOrQualityChanged = ((codec == 1 || codec == 2 || codec == 4) && codec != cap.codec) ||
                                         (maxMbps > 0 && maxMbps != cap.maxMbps) ||
                                         (jpegQuality >= 45 && jpegQuality <= 95 && jpegQuality != cap.jpegQuality);
            if (clampedFps > 0) cap.fps = clampedFps;
            if (maxMbps > 0) {
                cap.maxMbps = maxMbps;
                // 改上限只压低超限部分，不把编码器直接拉到满码率。
                cap.bitrateKbps = (cap.bitrateKbps > 0) ? MIN(cap.bitrateKbps, maxMbps * 1000) : MIN(maxMbps, gSRStartMbpsCap) * 1000;
            }
            if (codec == 1 || codec == 2 || codec == 4) {
                cap.codec = codec;
                if (codec == 2) {
                    [cap teardownVT];
                }
            }
            if (jpegQuality >= 45 && jpegQuality <= 95) cap.jpegQuality = jpegQuality;
            if (dimsChanged) {
                cap.maxW = maxW;
                cap.maxH = maxH;
                CGDisplayModeRef mode = CGDisplayCopyDisplayMode(cap.displayID);
                int pw = mode ? (int)CGDisplayModeGetPixelWidth(mode) : cap.capW;
                int ph = mode ? (int)CGDisplayModeGetPixelHeight(mode) : cap.capH;
                if (mode) CGDisplayModeRelease(mode);
                if (pw > 0 && ph > 0) {
                    if (pw > cap.maxW || ph > cap.maxH) {
                        double rx = (double)cap.maxW / (double)pw;
                        double ry = (double)cap.maxH / (double)ph;
                        double r = rx < ry ? rx : ry;
                        pw = (int)(pw * r);
                        ph = (int)(ph * r);
                    }
                    pw = (pw / 2) * 2;
                    ph = (ph / 2) * 2;
                    if (pw < 320) pw = 320;
                    if (ph < 240) ph = 240;
                    if (pw != cap.capW || ph != cap.capH) {
                        cap.capW = pw;
                        cap.capH = ph;
                        streamCfgChanged = YES;
                    }
                }
            }
            if (fpsChanged) streamCfgChanged = YES;
            cap.forceNextKey = YES;
            [cap applyVTRateLimits];
            nextFPS = cap.fps;
            curCapW = cap.capW > 0 ? cap.capW : 1920;
            curCapH = cap.capH > 0 ? cap.capH : 1080;
            if (codecOrQualityChanged && cap.lastPB) {
                uint64_t nowUs = (uint64_t)(CACurrentMediaTime() * 1000000.0);
                CMTime pts = CMTimeMake((int64_t)nowUs, 1000000);
                [cap encodePixelBuffer:cap.lastPB pts:pts ptsUs:nowUs];
            }
        });
        if (streamCfgChanged) {
            if (@available(macOS 12.3, *)) {
                if (cap.stream) {
                    SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
                    cfg.width = (size_t)curCapW;
                    cfg.height = (size_t)curCapH;
                    cfg.minimumFrameInterval = CMTimeMake(1, nextFPS);
                    cfg.pixelFormat = kCVPixelFormatType_32BGRA;
                    cfg.showsCursor = YES;
                    cfg.queueDepth = 4;
                    if (@available(macOS 13.0, *)) {
                        cfg.capturesAudio = cap.audioCaptureActive;
                        cfg.excludesCurrentProcessAudio = YES;
                        if (cap.audioCaptureActive) {
                            cfg.sampleRate = 48000;
                            cfg.channelCount = 2;
                        }
                    }
                    [cap.stream updateConfiguration:cfg completionHandler:nil];
                }
            }
        }
    });
}

void sr_mac_capture_set_bitrate(int kbps) {
    if (kbps < 1000) kbps = 1000;
    if (kbps > 40000) kbps = 40000;
    dispatch_async(srCapQueue(), ^{
        if (!gCapturer || !gCapturer.active) return;
        gCapturer.bitrateKbps = kbps;
        SRMacCapturer *cap = gCapturer;
        dispatch_async(srFrameQueue(), ^{
            if (cap && cap.active) {
                [cap applyVTRateLimits];
            }
        });
    });
}

void sr_mac_capture_force_keyframe(void) {
    dispatch_async(srCapQueue(), ^{
        if (gCapturer && gCapturer.active) {
            gCapturer.forceNextKey = YES;
            [gCapturer reemitLastFrameAsync];
        }
    });
}

void sr_mac_audio_set_enabled(int enabled) {
    gMacAudioEnabled = enabled ? 1 : 0;
    dispatch_async(srCapQueue(), ^{
        if (gCapturer) {
            gCapturer.audioEnabled = (enabled != 0);
        }
    });
}

void sr_mac_capture_stop(void) {
    dispatch_sync(srCapQueue(), ^{
        if (gCapturer) [gCapturer stopLocked];
    });
}

// ==================== Native Mouse, Wheel, Keyboard & Clipboard Injection ====================

static pthread_mutex_t gMacInputLock = PTHREAD_MUTEX_INITIALIZER;
static uint32_t gMouseDownMask = 0;
static double gLastClickTime = 0;
static CGPoint gLastClickPt = {0, 0};
static int gLastClickBtn = -1;
static int64_t gClickCount = 1;
static CGPoint gLastMousePt = {0, 0};

void sr_mac_inject_mouse(uint32_t displayID, int kind, double nx, double ny, int button) {
    if (displayID == 0) displayID = CGMainDisplayID();
    CGRect bounds = CGDisplayBounds(displayID);
    if (bounds.size.width <= 0 || bounds.size.height <= 0) return;
    if (nx < 0.0) nx = 0.0; if (nx > 1.0) nx = 1.0;
    if (ny < 0.0) ny = 0.0; if (ny > 1.0) ny = 1.0;
    if (button < 0 || button > 2) return;

    double spanW = bounds.size.width > 1.0 ? (bounds.size.width - 1.0) : bounds.size.width;
    double spanH = bounds.size.height > 1.0 ? (bounds.size.height - 1.0) : bounds.size.height;
    CGPoint pt = CGPointMake(bounds.origin.x + nx * spanW,
                             bounds.origin.y + ny * spanH);

    CGEventType evType = kCGEventMouseMoved;
    CGMouseButton cgBtn = kCGMouseButtonLeft;
    if (button == 2) cgBtn = kCGMouseButtonRight;
    else if (button == 1) cgBtn = kCGMouseButtonCenter;

    int64_t clickState = 1;
    pthread_mutex_lock(&gMacInputLock);
    gLastMousePt = pt;
    if (kind == 1) { // down
        gMouseDownMask |= (1u << (unsigned)button);
        double now = CACurrentMediaTime();
        double dblInt = 0.5;
        if (gLastClickBtn == button && (now - gLastClickTime) <= dblInt &&
            fabs(pt.x - gLastClickPt.x) <= 5.0 && fabs(pt.y - gLastClickPt.y) <= 5.0) {
            gClickCount = (gClickCount < 3) ? (gClickCount + 1) : 1;
        } else {
            gClickCount = 1;
        }
        gLastClickTime = now;
        gLastClickPt = pt;
        gLastClickBtn = button;
        clickState = gClickCount;
        if (button == 2) evType = kCGEventRightMouseDown;
        else if (button == 1) evType = kCGEventOtherMouseDown;
        else evType = kCGEventLeftMouseDown;
    } else if (kind == 2) { // up
        gMouseDownMask &= ~(1u << (unsigned)button);
        clickState = (gLastClickBtn == button && gClickCount > 0) ? gClickCount : 1;
        if (button == 2) evType = kCGEventRightMouseUp;
        else if (button == 1) evType = kCGEventOtherMouseUp;
        else evType = kCGEventLeftMouseUp;
    } else { // move or drag
        if (gMouseDownMask & (1u << 0)) {
            evType = kCGEventLeftMouseDragged;
            cgBtn = kCGMouseButtonLeft;
        } else if (gMouseDownMask & (1u << 2)) {
            evType = kCGEventRightMouseDragged;
            cgBtn = kCGMouseButtonRight;
        } else if (gMouseDownMask & (1u << 1)) {
            evType = kCGEventOtherMouseDragged;
            cgBtn = kCGMouseButtonCenter;
        } else {
            evType = kCGEventMouseMoved;
        }
    }
    pthread_mutex_unlock(&gMacInputLock);

    CGEventRef ev = CGEventCreateMouseEvent(NULL, evType, pt, cgBtn);
    if (ev) {
        if (kind == 1 || kind == 2) {
            CGEventSetIntegerValueField(ev, kCGMouseEventClickState, clickState);
        }
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

void sr_mac_inject_wheel(uint32_t displayID, double nx, double ny, int dx, int dy) {
    if (displayID == 0) displayID = CGMainDisplayID();
    if (nx < 0.0) nx = 0.0; if (nx > 1.0) nx = 1.0;
    if (ny < 0.0) ny = 0.0; if (ny > 1.0) ny = 1.0;
    CGRect bounds = CGDisplayBounds(displayID);
    if (bounds.size.width > 0 && bounds.size.height > 0) {
        double spanW = bounds.size.width > 1.0 ? (bounds.size.width - 1.0) : bounds.size.width;
        double spanH = bounds.size.height > 1.0 ? (bounds.size.height - 1.0) : bounds.size.height;
        CGPoint pt = CGPointMake(bounds.origin.x + nx * spanW,
                                 bounds.origin.y + ny * spanH);
        CGEventRef mv = CGEventCreateMouseEvent(NULL, kCGEventMouseMoved, pt, kCGMouseButtonLeft);
        if (mv) { CGEventPost(kCGHIDEventTap, mv); CFRelease(mv); }
    }
    CGEventRef ev = CGEventCreateScrollWheelEvent2(NULL, kCGScrollEventUnitPixel, 2, -dy, -dx, 0);
    if (ev) {
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

void sr_mac_inject_key(int keyCode, int isDown, uint64_t flags) {
    BOOL isModKey = (keyCode >= 0x36 && keyCode <= 0x3E);
    CGEventRef ev = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)keyCode, isDown != 0);
    if (ev) {
        if (isModKey) {
            CGEventSetType(ev, kCGEventFlagsChanged);
        }
        CGEventSetFlags(ev, (CGEventFlags)flags);
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

void sr_mac_release_all_inputs(void) {
    pthread_mutex_lock(&gMacInputLock);
    uint32_t mask = gMouseDownMask;
    CGPoint pt = gLastMousePt;
    gMouseDownMask = 0;
    gClickCount = 1;
    gLastClickBtn = -1;
    pthread_mutex_unlock(&gMacInputLock);

    if (mask & (1u << 0)) {
        CGEventRef ev = CGEventCreateMouseEvent(NULL, kCGEventLeftMouseUp, pt, kCGMouseButtonLeft);
        if (ev) { CGEventPost(kCGHIDEventTap, ev); CFRelease(ev); }
    }
    if (mask & (1u << 1)) {
        CGEventRef ev = CGEventCreateMouseEvent(NULL, kCGEventOtherMouseUp, pt, kCGMouseButtonCenter);
        if (ev) { CGEventPost(kCGHIDEventTap, ev); CFRelease(ev); }
    }
    if (mask & (1u << 2)) {
        CGEventRef ev = CGEventCreateMouseEvent(NULL, kCGEventRightMouseUp, pt, kCGMouseButtonRight);
        if (ev) { CGEventPost(kCGHIDEventTap, ev); CFRelease(ev); }
    }
    static const CGKeyCode mods[] = {0x37, 0x36, 0x38, 0x3C, 0x3A, 0x3D, 0x3B, 0x3E};
    for (size_t i = 0; i < sizeof(mods)/sizeof(mods[0]); i++) {
        CGEventRef ev = CGEventCreateKeyboardEvent(NULL, mods[i], false);
        if (ev) {
            CGEventSetType(ev, kCGEventFlagsChanged);
            CGEventSetFlags(ev, 0);
            CGEventPost(kCGHIDEventTap, ev);
            CFRelease(ev);
        }
    }
}

void sr_mac_inject_unicode(const char *utf8) {
    if (!utf8 || !utf8[0]) return;
    @autoreleasepool {
        NSString *s = [NSString stringWithUTF8String:utf8];
        if (!s || s.length == 0) return;
        NSUInteger totalLen = s.length;
        UniChar *buf = (UniChar *)malloc(sizeof(UniChar) * totalLen);
        if (!buf) return;
        [s getCharacters:buf range:NSMakeRange(0, totalLen)];
        // CoreGraphics caps CGEventKeyboardSetUnicodeString at 20 UniChars per event;
        // chunk safely at <= 16 UTF-16 units without splitting high/low surrogate pairs!
        NSUInteger pos = 0;
        while (pos < totalLen) {
            NSUInteger chunk = totalLen - pos;
            if (chunk > 16) {
                chunk = 16;
                UniChar last = buf[pos + chunk - 1];
                if (last >= 0xD800 && last <= 0xDBFF && pos + chunk < totalLen) {
                    chunk--;
                }
            }
            if (chunk == 0) chunk = 1;
            CGEventRef down = CGEventCreateKeyboardEvent(NULL, 0, true);
            CGEventRef up = CGEventCreateKeyboardEvent(NULL, 0, false);
            if (down) {
                CGEventSetFlags(down, 0);
                CGEventKeyboardSetUnicodeString(down, chunk, buf + pos);
                CGEventPost(kCGHIDEventTap, down);
                CFRelease(down);
            }
            if (up) {
                CGEventSetFlags(up, 0);
                CGEventKeyboardSetUnicodeString(up, chunk, buf + pos);
                CGEventPost(kCGHIDEventTap, up);
                CFRelease(up);
            }
            pos += chunk;
        }
        free(buf);
    }
}

char *sr_mac_get_clipboard(void) {
    @autoreleasepool {
        NSString *s = [[NSPasteboard generalPasteboard] stringForType:NSPasteboardTypeString];
        if (!s) return strdup("");
        return strdup([s UTF8String]);
    }
}

void sr_mac_set_clipboard(const char *utf8) {
    if (!utf8) return;
    @autoreleasepool {
        NSString *s = [NSString stringWithUTF8String:utf8];
        if (!s) return;
        NSPasteboard *pb = [NSPasteboard generalPasteboard];
        [pb clearContents];
        [pb setString:s forType:NSPasteboardTypeString];
    }
}

typedef void (*SACLockFn)(void);
static SACLockFn srLockFunction(void) {
    static SACLockFn sLockFn = NULL;
    static dispatch_once_t onceToken;
    dispatch_once(&onceToken, ^{
        // Never dlclose Apple private system frameworks — keep mapped with RTLD_NODELETE
        void *h = dlopen("/System/Library/PrivateFrameworks/login.framework/Versions/Current/login", RTLD_LAZY | RTLD_NODELETE);
        if (h) {
            sLockFn = (SACLockFn)dlsym(h, "SACLockScreenImmediate");
        }
    });
    return sLockFn;
}

int sr_mac_can_lock(void) {
    return srLockFunction() != NULL;
}

int sr_mac_lock_screen(void) {
    // 显示器休眠并不保证需要密码才能恢复，不能代替锁屏。
    SACLockFn lock = srLockFunction();
    if (!lock) return -1;
    lock();
    return 0;
}

static pthread_mutex_t gMacMuteLock = PTHREAD_MUTEX_INITIALIZER;
static BOOL gMacSavedMuteValid = NO;
static UInt32 gMacSavedMuteVal = 0;
static AudioDeviceID gMacSavedMuteDev = kAudioObjectUnknown;

static AudioDeviceID srMacDefaultOutputDevice(void) {
    AudioDeviceID dev = kAudioObjectUnknown;
    UInt32 size = sizeof(dev);
    AudioObjectPropertyAddress addr = {
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal,
        kAudioObjectPropertyElementMain
    };
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &addr, 0, NULL, &size, &dev) != noErr) {
        return kAudioObjectUnknown;
    }
    return dev;
}

static BOOL srMacReadMute(AudioDeviceID dev, UInt32 *outMuted) {
    AudioObjectPropertyElement elems[3] = {kAudioObjectPropertyElementMain, 1, 2};
    for (int i = 0; i < 3; i++) {
        AudioObjectPropertyAddress addr = {
            kAudioDevicePropertyMute,
            kAudioDevicePropertyScopeOutput,
            elems[i]
        };
        if (AudioObjectHasProperty(dev, &addr)) {
            UInt32 val = 0;
            UInt32 sz = sizeof(val);
            if (AudioObjectGetPropertyData(dev, &addr, 0, NULL, &sz, &val) == noErr) {
                if (outMuted) *outMuted = val;
                return YES;
            }
        }
    }
    return NO;
}

static BOOL srMacWriteMute(AudioDeviceID dev, UInt32 muted) {
    BOOL any = NO;
    AudioObjectPropertyElement elems[3] = {kAudioObjectPropertyElementMain, 1, 2};
    for (int i = 0; i < 3; i++) {
        AudioObjectPropertyAddress addr = {
            kAudioDevicePropertyMute,
            kAudioDevicePropertyScopeOutput,
            elems[i]
        };
        Boolean settable = false;
        if (AudioObjectHasProperty(dev, &addr) &&
            AudioObjectIsPropertySettable(dev, &addr, &settable) == noErr &&
            settable) {
            UInt32 val = muted ? 1 : 0;
            if (AudioObjectSetPropertyData(dev, &addr, 0, NULL, sizeof(val), &val) == noErr) {
                any = YES;
                if (i == 0) break;
            }
        }
    }
    return any;
}

int sr_mac_set_host_muted(int muted, int restoreSaved) {
    pthread_mutex_lock(&gMacMuteLock);
    int rc = 0;
    if (muted) {
        AudioDeviceID dev = srMacDefaultOutputDevice();
        if (dev == kAudioObjectUnknown) {
            pthread_mutex_unlock(&gMacMuteLock);
            return -1;
        }
        UInt32 cur = 0;
        BOOL readOK = srMacReadMute(dev, &cur);
        if (!srMacWriteMute(dev, 1)) {
            pthread_mutex_unlock(&gMacMuteLock);
            return -2;
        }
        if (!gMacSavedMuteValid && readOK) {
            gMacSavedMuteVal = cur;
            gMacSavedMuteDev = dev;
            gMacSavedMuteValid = YES;
        }
    } else {
        AudioDeviceID dev = (gMacSavedMuteValid && gMacSavedMuteDev != kAudioObjectUnknown)
            ? gMacSavedMuteDev
            : srMacDefaultOutputDevice();
        if (dev == kAudioObjectUnknown) {
            pthread_mutex_unlock(&gMacMuteLock);
            return -1;
        }
        // Explicit Unmute (restoreSaved == 0) always unmutes; disconnect auto-restore restores original saved state
        UInt32 targetVal = (restoreSaved && gMacSavedMuteValid) ? gMacSavedMuteVal : 0;
        if (!srMacWriteMute(dev, targetVal)) {
            AudioDeviceID fallbackDev = srMacDefaultOutputDevice();
            if (fallbackDev == kAudioObjectUnknown || fallbackDev == dev || !srMacWriteMute(fallbackDev, 0)) {
                rc = -2;
            } else {
                gMacSavedMuteValid = NO;
                gMacSavedMuteDev = kAudioObjectUnknown;
            }
        } else {
            gMacSavedMuteValid = NO;
            gMacSavedMuteDev = kAudioObjectUnknown;
        }
    }
    pthread_mutex_unlock(&gMacMuteLock);
    return rc;
}
