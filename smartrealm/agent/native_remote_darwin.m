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
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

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
        CGDirectDisplayID ids[16];
        uint32_t count = 0;
        if (CGGetActiveDisplayList(16, ids, &count) != kCGErrorSuccess || count == 0) {
            return strdup("[]");
        }
        CGDirectDisplayID mainID = CGMainDisplayID();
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

            NSString *name = nil;
            for (NSScreen *scr in [NSScreen screens]) {
                NSNumber *num = scr.deviceDescription[@"NSScreenNumber"];
                if (num && num.unsignedIntValue == did) {
                    if (@available(macOS 10.15, *)) {
                        name = scr.localizedName;
                    }
                    break;
                }
            }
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
                @"isVirtual": @(NO),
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
            BOOL match = (w == width && h == height) || (pw == width && ph == height);
            if (!match) continue;
            int score = 10;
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
@property (assign) uint32_t displayID;
@property (assign) int fps;
@property (assign) int maxMbps;
@property (assign) int bitrateKbps;
@property (assign) int codec; // 1=H264, 2=JPEG
@property (assign) int jpegQuality;
@property (assign) int capW;
@property (assign) int capH;
@property (assign) int maxW;
@property (assign) int maxH;
@property (assign) BOOL forceNextKey;
@property (assign) BOOL active;
@property (assign) BOOL audioEnabled;
@property (assign) BOOL audioCaptureActive;
@property (assign) CVPixelBufferRef lastPB;
@property (strong) CIContext *ciCtx;
@end

static SRMacCapturer *gCapturer = nil;
static volatile int gMacAudioEnabled = 0;

static void srVTOutputCallback(void *outputCallbackRefCon,
                               void *sourceFrameRefCon,
                               OSStatus status,
                               VTEncodeInfoFlags infoFlags,
                               CMSampleBufferRef sampleBuffer) {
    (void)sourceFrameRefCon;
    (void)infoFlags;
    if (status != noErr || !sampleBuffer || !CMSampleBufferDataIsReady(sampleBuffer)) return;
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
    if (fmt) {
        CMVideoDimensions dims = CMVideoFormatDescriptionGetDimensions(fmt);
        if (dims.width > 0 && dims.height > 0) {
            w = dims.width;
            h = dims.height;
        }
    }

    if (isKey && fmt) {
        size_t paramCount = 0;
        CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, 0, NULL, NULL, &paramCount, NULL);
        for (size_t i = 0; i < paramCount; i++) {
            const uint8_t *psPtr = NULL;
            size_t psLen = 0;
            if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(fmt, i, &psPtr, &psLen, NULL, NULL) == noErr && psPtr && psLen > 0) {
                [annexB appendBytes:startCode length:4];
                [annexB appendBytes:psPtr length:psLen];
            }
        }
    }

    CMBlockBufferRef block = CMSampleBufferGetDataBuffer(sampleBuffer);
    if (!block) return;
    size_t totalLen = 0;
    char *dataPtr = NULL;
    if (CMBlockBufferGetDataPointer(block, 0, NULL, &totalLen, &dataPtr) != kCMBlockBufferNoErr || !dataPtr) {
        return;
    }

    size_t offset = 0;
    while (offset + 4 <= totalLen) {
        uint32_t naluLen = 0;
        memcpy(&naluLen, dataPtr + offset, 4);
        naluLen = CFSwapInt32BigToHost(naluLen);
        offset += 4;
        if (naluLen == 0 || offset + naluLen > totalLen) break;
        [annexB appendBytes:startCode length:4];
        [annexB appendBytes:(dataPtr + offset) length:naluLen];
        offset += naluLen;
    }

    if (annexB.length > 0) {
        CMTime pts = CMSampleBufferGetPresentationTimeStamp(sampleBuffer);
        uint64_t ptsUs = 0;
        if (CMTIME_IS_VALID(pts) && pts.timescale > 0) {
            ptsUs = (uint64_t)((double)pts.value * 1000000.0 / (double)pts.timescale);
        }
        srMacOnEncodedFrame(1, isKey ? 1 : 0, w, h, ptsUs, annexB.bytes, (int)annexB.length);
    }
}

@implementation SRMacCapturer

- (void)teardownVT {
    if (self.vtSession) {
        VTCompressionSessionInvalidate(self.vtSession);
        CFRelease(self.vtSession);
        self.vtSession = NULL;
    }
}

- (BOOL)ensureVTForWidth:(int)w height:(int)h {
    if (self.vtSession && self.capW == w && self.capH == h) {
        return YES;
    }
    [self teardownVT];
    self.capW = w;
    self.capH = h;

    NSMutableDictionary *encoderSpec = [NSMutableDictionary dictionaryWithDictionary:@{
        (__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: @YES,
    }];
    if (@available(macOS 11.3, *)) {
        encoderSpec[(__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = @YES;
    }
    OSStatus st = VTCompressionSessionCreate(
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
    if (st != noErr || !self.vtSession) {
        return NO;
    }
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_MaxFrameDelayCount, (__bridge CFNumberRef)@(0));
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_ProfileLevel, kVTProfileLevel_H264_Main_AutoLevel);
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_H264EntropyMode, kVTH264EntropyMode_CABAC);
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_Quality, (__bridge CFNumberRef)@(0.85));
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
    int keyInt = fps * 2;
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFNumberRef)@(fps));
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_MaxKeyFrameInterval, (__bridge CFNumberRef)@(keyInt));
    VTSessionSetProperty(self.vtSession, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, (__bridge CFNumberRef)@(2.0));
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
    if (self.codec == 1) {
        if ([self ensureVTForWidth:w height:h]) {
            NSDictionary *frameProps = nil;
            if (self.forceNextKey) {
                self.forceNextKey = NO;
                frameProps = @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES};
            }
            CMTime dur = CMTimeMake(1, self.fps > 0 ? self.fps : 60);
            VTCompressionSessionEncodeFrame(self.vtSession, pb, pts, dur, (__bridge CFDictionaryRef)frameProps, NULL, NULL);
            return;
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

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error API_AVAILABLE(macos(12.3)) {
    (void)stream;
    (void)error;
}

- (void)stopLocked {
    self.active = NO;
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
            gCapturer.bitrateKbps = gCapturer.maxMbps * 1000;
            gCapturer.codec = (codec == 2) ? 2 : 1;
            gCapturer.jpegQuality = (jpegQuality >= 45 && jpegQuality <= 95) ? jpegQuality : 84;
            gCapturer.maxW = maxW > 0 ? maxW : 3840;
            gCapturer.maxH = maxH > 0 ? maxH : 2160;
            gCapturer.forceNextKey = YES;
            gCapturer.audioEnabled = (gMacAudioEnabled != 0);
            gCapturer.audioCaptureActive = NO;

            dispatch_semaphore_t sem = dispatch_semaphore_create(0);
            [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:YES completionHandler:^(SCShareableContent * _Nullable content, NSError * _Nullable err) {
                if (err || !content || content.displays.count == 0) {
                    result = -1;
                    dispatch_semaphore_signal(sem);
                    return;
                }
                SCDisplay *target = nil;
                for (SCDisplay *d in content.displays) {
                    if (d.displayID == gCapturer.displayID) {
                        target = d;
                        break;
                    }
                }
                if (!target) target = content.displays.firstObject;
                gCapturer.displayID = target.displayID;

                CGDisplayModeRef mode = CGDisplayCopyDisplayMode(target.displayID);
                int pw = mode ? (int)CGDisplayModeGetPixelWidth(mode) : (int)target.width;
                int ph = mode ? (int)CGDisplayModeGetPixelHeight(mode) : (int)target.height;
                if (mode) CGDisplayModeRelease(mode);
                if (pw <= 0 || ph <= 0) { pw = (int)target.width; ph = (int)target.height; }

                // Fit inside maxW x maxH preserving aspect ratio and even dimensions for H.264
                if (pw > gCapturer.maxW || ph > gCapturer.maxH) {
                    double rx = (double)gCapturer.maxW / (double)pw;
                    double ry = (double)gCapturer.maxH / (double)ph;
                    double r = rx < ry ? rx : ry;
                    pw = (int)(pw * r);
                    ph = (int)(ph * r);
                }
                pw = (pw / 2) * 2;
                ph = (ph / 2) * 2;
                if (pw < 320) pw = 320;
                if (ph < 240) ph = 240;
                gCapturer.capW = pw;
                gCapturer.capH = ph;

                SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:target excludingWindows:@[]];

                BOOL (^tryStartStream)(BOOL) = ^BOOL(BOOL withAudio) {
                    SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
                    cfg.width = (size_t)pw;
                    cfg.height = (size_t)ph;
                    cfg.minimumFrameInterval = CMTimeMake(1, gCapturer.fps);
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

                    SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:gCapturer];
                    NSError *addErr = nil;
                    [stream addStreamOutput:gCapturer type:SCStreamOutputTypeScreen sampleHandlerQueue:srFrameQueue() error:&addErr];
                    if (addErr) {
                        return NO;
                    }
                    if (withAudio) {
                        if (@available(macOS 13.0, *)) {
                            NSError *audioAddErr = nil;
                            [stream addStreamOutput:gCapturer type:SCStreamOutputTypeAudio sampleHandlerQueue:srAudioQueue() error:&audioAddErr];
                            if (audioAddErr) {
                                withAudio = NO;
                            }
                        } else {
                            withAudio = NO;
                        }
                    }
                    gCapturer.stream = stream;
                    gCapturer.active = YES;
                    gCapturer.audioCaptureActive = withAudio;

                    __block BOOL started = NO;
                    dispatch_semaphore_t startSem = dispatch_semaphore_create(0);
                    [stream startCaptureWithCompletionHandler:^(NSError * _Nullable startErr) {
                        if (!startErr) {
                            started = YES;
                        } else {
                            gCapturer.active = NO;
                            gCapturer.stream = nil;
                            gCapturer.audioCaptureActive = NO;
                        }
                        dispatch_semaphore_signal(startSem);
                    }];
                    if (dispatch_semaphore_wait(startSem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(4 * NSEC_PER_SEC))) != 0) {
                        gCapturer.active = NO;
                        gCapturer.stream = nil;
                        gCapturer.audioCaptureActive = NO;
                        return NO;
                    }
                    return started;
                };

                // Try with ScreenCaptureKit audio first on macOS 13+; if audio fails (headless Mac / TCC audio quirk),
                // immediately retry video-only so screen capture is NEVER killed by an audio init error!
                BOOL ok = NO;
                if (@available(macOS 13.0, *)) {
                    ok = tryStartStream(YES);
                }
                if (!ok) {
                    ok = tryStartStream(NO);
                }
                if (!ok) {
                    result = -3;
                }
                dispatch_semaphore_signal(sem);
            }];
            if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, (int64_t)(10 * NSEC_PER_SEC))) != 0) {
                result = -4;
            }
        });
        return result;
    }
    return -99;
}

void sr_mac_capture_update(int fps, int maxMbps, int codec, int jpegQuality) {
    dispatch_async(srCapQueue(), ^{
        if (!gCapturer || !gCapturer.active) return;
        BOOL fpsChanged = (fps > 0 && fps != gCapturer.fps);
        BOOL codecOrQualityChanged = ((codec == 1 || codec == 2) && codec != gCapturer.codec) ||
                                     (maxMbps > 0 && maxMbps != gCapturer.maxMbps) ||
                                     (jpegQuality >= 45 && jpegQuality <= 95 && jpegQuality != gCapturer.jpegQuality);
        if (fps > 0 && fps <= 120) gCapturer.fps = fps;
        if (maxMbps > 0) {
            gCapturer.maxMbps = maxMbps;
            gCapturer.bitrateKbps = maxMbps * 1000;
        }
        if (codec == 1 || codec == 2) gCapturer.codec = codec;
        if (jpegQuality >= 45 && jpegQuality <= 95) gCapturer.jpegQuality = jpegQuality;
        gCapturer.forceNextKey = YES;
        SRMacCapturer *cap = gCapturer;
        dispatch_async(srFrameQueue(), ^{
            if (cap && cap.active) {
                [cap applyVTRateLimits];
            }
        });
        if (fpsChanged) {
            if (@available(macOS 12.3, *)) {
                if (gCapturer.stream) {
                    SCStreamConfiguration *cfg = [[SCStreamConfiguration alloc] init];
                    cfg.width = (size_t)(gCapturer.capW > 0 ? gCapturer.capW : 1920);
                    cfg.height = (size_t)(gCapturer.capH > 0 ? gCapturer.capH : 1080);
                    cfg.minimumFrameInterval = CMTimeMake(1, gCapturer.fps);
                    cfg.pixelFormat = kCVPixelFormatType_32BGRA;
                    cfg.showsCursor = YES;
                    cfg.queueDepth = 4;
                    if (@available(macOS 13.0, *)) {
                        cfg.capturesAudio = gCapturer.audioCaptureActive;
                        cfg.excludesCurrentProcessAudio = YES;
                        if (gCapturer.audioCaptureActive) {
                            cfg.sampleRate = 48000;
                            cfg.channelCount = 2;
                        }
                    }
                    [gCapturer.stream updateConfiguration:cfg completionHandler:nil];
                }
            }
        }
        if (codecOrQualityChanged) {
            [gCapturer reemitLastFrameAsync];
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

static uint32_t gMouseDownMask = 0;

void sr_mac_inject_mouse(uint32_t displayID, int kind, double nx, double ny, int button) {
    if (displayID == 0) displayID = CGMainDisplayID();
    CGRect bounds = CGDisplayBounds(displayID);
    if (bounds.size.width <= 0 || bounds.size.height <= 0) return;
    if (nx < 0.0) nx = 0.0; if (nx > 1.0) nx = 1.0;
    if (ny < 0.0) ny = 0.0; if (ny > 1.0) ny = 1.0;

    CGPoint pt = CGPointMake(bounds.origin.x + nx * bounds.size.width,
                             bounds.origin.y + ny * bounds.size.height);

    CGEventType evType = kCGEventMouseMoved;
    CGMouseButton cgBtn = kCGMouseButtonLeft;
    if (button == 2) cgBtn = kCGMouseButtonRight;
    else if (button == 1) cgBtn = kCGMouseButtonCenter;

    if (kind == 1) { // down
        gMouseDownMask |= (1u << button);
        if (button == 2) evType = kCGEventRightMouseDown;
        else if (button == 1) evType = kCGEventOtherMouseDown;
        else evType = kCGEventLeftMouseDown;
    } else if (kind == 2) { // up
        gMouseDownMask &= ~(1u << button);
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

    CGEventRef ev = CGEventCreateMouseEvent(NULL, evType, pt, cgBtn);
    if (ev) {
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

void sr_mac_inject_wheel(uint32_t displayID, double nx, double ny, int dx, int dy) {
    if (displayID == 0) displayID = CGMainDisplayID();
    CGRect bounds = CGDisplayBounds(displayID);
    if (bounds.size.width > 0 && bounds.size.height > 0) {
        CGPoint pt = CGPointMake(bounds.origin.x + nx * bounds.size.width,
                                 bounds.origin.y + ny * bounds.size.height);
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
    CGEventRef ev = CGEventCreateKeyboardEvent(NULL, (CGKeyCode)keyCode, isDown != 0);
    if (ev) {
        if (flags != 0) {
            CGEventSetFlags(ev, (CGEventFlags)flags);
        }
        CGEventPost(kCGHIDEventTap, ev);
        CFRelease(ev);
    }
}

void sr_mac_inject_unicode(const char *utf8) {
    if (!utf8 || !utf8[0]) return;
    @autoreleasepool {
        NSString *s = [NSString stringWithUTF8String:utf8];
        if (!s || s.length == 0) return;
        NSUInteger len = s.length;
        UniChar *buf = (UniChar *)malloc(sizeof(UniChar) * len);
        if (!buf) return;
        [s getCharacters:buf range:NSMakeRange(0, len)];
        CGEventRef down = CGEventCreateKeyboardEvent(NULL, 0, true);
        CGEventRef up = CGEventCreateKeyboardEvent(NULL, 0, false);
        if (down) {
            CGEventKeyboardSetUnicodeString(down, len, buf);
            CGEventPost(kCGHIDEventTap, down);
            CFRelease(down);
        }
        if (up) {
            CGEventKeyboardSetUnicodeString(up, len, buf);
            CGEventPost(kCGHIDEventTap, up);
            CFRelease(up);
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
