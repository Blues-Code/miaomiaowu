package main

// Cross-platform video utilities for the native remote desktop engine:
//   - Even-dimension aspect-preserving scaling math
//   - Fast fixed-point BT.601 BGRA -> NV12 conversion (with optional 2D box/nearest scaling)
//   - Annex-B H.264 NALU parser, IDR detection, and SPS/PPS caching & prepending

// fitEvenVideoDims scales (srcW, srcH) to fit within (maxW, maxH) preserving aspect ratio
// and rounds down to even dimensions required by NV12 / H.264 4:2:0 encoders.
func fitEvenVideoDims(srcW, srcH, maxW, maxH int) (int, int) {
	if srcW <= 0 || srcH <= 0 {
		return 1280, 720
	}
	w, h := srcW, srcH
	if maxW > 0 && maxH > 0 && (w > maxW || h > maxH) {
		// Compare srcW/maxW vs srcH/maxH without float inaccuracy
		if w*maxH >= h*maxW {
			h = (h * maxW) / w
			w = maxW
		} else {
			w = (w * maxH) / h
			h = maxH
		}
	}
	w &^= 1
	h &^= 1
	if w < 320 {
		w = 320
	}
	if h < 240 {
		h = 240
	}
	return w, h
}

// convertBGRAToNV12 converts a top-down BGRA image (srcW x srcH, srcStride bytes/row)
// into a packed NV12 buffer of size dstW*dstH*3/2 (even dstW, dstH).
// Uses integer BT.601 studio-range (Y: 16..235, UV: 16..240) matching Windows Media Foundation NV12 expectations.
func convertBGRAToNV12(bgra []byte, srcStride, srcW, srcH int, dstNV12 []byte, dstW, dstH int) {
	ySize := dstW * dstH
	uvOff := ySize
	if len(dstNV12) < ySize+ySize/2 || srcW <= 0 || srcH <= 0 || dstW <= 0 || dstH <= 0 {
		return
	}
	if srcStride < srcW*4 {
		srcStride = srcW * 4
	}
	if len(bgra) < (srcH-1)*srcStride+srcW*4 {
		return
	}

	// Fast 1:1 unscaled path (avoids per-pixel index math; 2x2 luma+chroma block per iteration)
	if srcW == dstW && srcH == dstH {
		for y := 0; y < dstH; y += 2 {
			r0 := y * srcStride
			r1 := r0 + srcStride
			y0Off := y * dstW
			y1Off := y0Off + dstW
			uvRow := uvOff + (y>>1)*dstW

			for x := 0; x < dstW; x += 2 {
				p00 := r0 + x*4
				b00, g00, rr00 := int(bgra[p00]), int(bgra[p00+1]), int(bgra[p00+2])
				p01 := p00 + 4
				b01, g01, rr01 := int(bgra[p01]), int(bgra[p01+1]), int(bgra[p01+2])
				p10 := r1 + x*4
				b10, g10, rr10 := int(bgra[p10]), int(bgra[p10+1]), int(bgra[p10+2])
				p11 := p10 + 4
				b11, g11, rr11 := int(bgra[p11]), int(bgra[p11+1]), int(bgra[p11+2])

				dstNV12[y0Off+x] = uint8(((66*rr00 + 129*g00 + 25*b00 + 128) >> 8) + 16)
				dstNV12[y0Off+x+1] = uint8(((66*rr01 + 129*g01 + 25*b01 + 128) >> 8) + 16)
				dstNV12[y1Off+x] = uint8(((66*rr10 + 129*g10 + 25*b10 + 128) >> 8) + 16)
				dstNV12[y1Off+x+1] = uint8(((66*rr11 + 129*g11 + 25*b11 + 128) >> 8) + 16)

				rAvg := (rr00 + rr01 + rr10 + rr11 + 2) >> 2
				gAvg := (g00 + g01 + g10 + g11 + 2) >> 2
				bAvg := (b00 + b01 + b10 + b11 + 2) >> 2
				dstNV12[uvRow+x] = uint8(((-38*rAvg - 74*gAvg + 112*bAvg + 128) >> 8) + 128)
				dstNV12[uvRow+x+1] = uint8(((112*rAvg - 94*gAvg - 18*bAvg + 128) >> 8) + 128)
			}
		}
		return
	}

	// Scaled path using precomputed x offsets
	xMap := make([]int, dstW)
	for x := 0; x < dstW; x++ {
		sx := (x * srcW) / dstW
		if sx >= srcW {
			sx = srcW - 1
		}
		xMap[x] = sx * 4
	}
	for y := 0; y < dstH; y += 2 {
		sy0 := (y * srcH) / dstH
		if sy0 >= srcH {
			sy0 = srcH - 1
		}
		sy1 := ((y + 1) * srcH) / dstH
		if sy1 >= srcH {
			sy1 = srcH - 1
		}
		r0 := sy0 * srcStride
		r1 := sy1 * srcStride
		y0Off := y * dstW
		y1Off := y0Off + dstW
		uvRow := uvOff + (y>>1)*dstW

		for x := 0; x < dstW; x += 2 {
			sx0, sx1 := xMap[x], xMap[x+1]
			p00 := r0 + sx0
			b00, g00, rr00 := int(bgra[p00]), int(bgra[p00+1]), int(bgra[p00+2])
			p01 := r0 + sx1
			b01, g01, rr01 := int(bgra[p01]), int(bgra[p01+1]), int(bgra[p01+2])
			p10 := r1 + sx0
			b10, g10, rr10 := int(bgra[p10]), int(bgra[p10+1]), int(bgra[p10+2])
			p11 := r1 + sx1
			b11, g11, rr11 := int(bgra[p11]), int(bgra[p11+1]), int(bgra[p11+2])

			dstNV12[y0Off+x] = uint8(((66*rr00 + 129*g00 + 25*b00 + 128) >> 8) + 16)
			dstNV12[y0Off+x+1] = uint8(((66*rr01 + 129*g01 + 25*b01 + 128) >> 8) + 16)
			dstNV12[y1Off+x] = uint8(((66*rr10 + 129*g10 + 25*b10 + 128) >> 8) + 16)
			dstNV12[y1Off+x+1] = uint8(((66*rr11 + 129*g11 + 25*b11 + 128) >> 8) + 16)

			rAvg := (rr00 + rr01 + rr10 + rr11 + 2) >> 2
			gAvg := (g00 + g01 + g10 + g11 + 2) >> 2
			bAvg := (b00 + b01 + b10 + b11 + 2) >> 2
			dstNV12[uvRow+x] = uint8(((-38*rAvg - 74*gAvg + 112*bAvg + 128) >> 8) + 128)
			dstNV12[uvRow+x+1] = uint8(((112*rAvg - 94*gAvg - 18*bAvg + 128) >> 8) + 128)
		}
	}
}

type h264AnnexBInfo struct {
	HasSPS bool
	HasPPS bool
	HasIDR bool
	SPS    []byte // with 4-byte start code
	PPS    []byte // with 4-byte start code
}

// inspectH264AnnexB scans Annex-B NAL units (3-byte or 4-byte start codes) and reports
// whether SPS (7), PPS (8), or IDR (5) slices are present, extracting SPS/PPS for caching.
func inspectH264AnnexB(data []byte) h264AnnexBInfo {
	var info h264AnnexBInfo
	n := len(data)
	findStart := func(from int) (pos, scLen int) {
		for i := from; i+2 < n; i++ {
			if data[i] == 0 && data[i+1] == 0 {
				if data[i+2] == 1 {
					return i, 3
				}
				if i+3 < n && data[i+2] == 0 && data[i+3] == 1 {
					return i, 4
				}
			}
		}
		return -1, 0
	}

	pos, scLen := findStart(0)
	for pos >= 0 {
		nalStart := pos + scLen
		nextPos, nextSC := findStart(nalStart)
		nalEnd := n
		if nextPos >= 0 {
			nalEnd = nextPos
		}
		if nalStart < nalEnd {
			nalType := data[nalStart] & 0x1F
			switch nalType {
			case 5:
				info.HasIDR = true
			case 7:
				info.HasSPS = true
				nal := make([]byte, 4+(nalEnd-nalStart))
				nal[3] = 1
				copy(nal[4:], data[nalStart:nalEnd])
				info.SPS = nal
			case 8:
				info.HasPPS = true
				nal := make([]byte, 4+(nalEnd-nalStart))
				nal[3] = 1
				copy(nal[4:], data[nalStart:nalEnd])
				info.PPS = nal
			}
		}
		pos, scLen = nextPos, nextSC
	}
	return info
}

// ensureAnnexBKeyHasParamSets guarantees every IDR keyframe carries inline SPS+PPS
// (required by WebRTC H.264 RTP packetizer and browser VideoDecoder on join/recovery).
func ensureAnnexBKeyHasParamSets(data []byte, cachedSPS, cachedPPS []byte) ([]byte, bool, []byte, []byte) {
	info := inspectH264AnnexB(data)
	sps, pps := cachedSPS, cachedPPS
	if len(info.SPS) > 0 {
		sps = info.SPS
	}
	if len(info.PPS) > 0 {
		pps = info.PPS
	}
	isKey := info.HasIDR
	if isKey && (!info.HasSPS || !info.HasPPS) && len(sps) > 0 && len(pps) > 0 {
		out := make([]byte, 0, len(sps)+len(pps)+len(data))
		if !info.HasSPS {
			out = append(out, sps...)
		}
		if !info.HasPPS {
			out = append(out, pps...)
		}
		out = append(out, data...)
		return out, true, sps, pps
	}
	return data, isKey, sps, pps
}

type h265AnnexBInfo struct {
	HasVPS  bool
	HasSPS  bool
	HasPPS  bool
	HasIRAP bool
	VPS     []byte // with 4-byte start code
	SPS     []byte // with 4-byte start code
	PPS     []byte // with 4-byte start code
}

// inspectH265AnnexB scans Annex-B HEVC/H.265 NAL units (3-byte or 4-byte start codes) and reports
// whether VPS (32), SPS (33), PPS (34), or IRAP random-access slices (16..21: BLA/IDR/CRA) are present.
func inspectH265AnnexB(data []byte) h265AnnexBInfo {
	var info h265AnnexBInfo
	n := len(data)
	findStart := func(from int) (pos, scLen int) {
		for i := from; i+2 < n; i++ {
			if data[i] == 0 && data[i+1] == 0 {
				if data[i+2] == 1 {
					return i, 3
				}
				if i+3 < n && data[i+2] == 0 && data[i+3] == 1 {
					return i, 4
				}
			}
		}
		return -1, 0
	}

	pos, scLen := findStart(0)
	for pos >= 0 {
		nalStart := pos + scLen
		nextPos, nextSC := findStart(nalStart)
		nalEnd := n
		if nextPos >= 0 {
			nalEnd = nextPos
		}
		if nalStart+2 <= nalEnd {
			nalType := (data[nalStart] >> 1) & 0x3F
			switch {
			case nalType >= 16 && nalType <= 21:
				info.HasIRAP = true
			case nalType == 32:
				info.HasVPS = true
				nal := make([]byte, 4+(nalEnd-nalStart))
				nal[3] = 1
				copy(nal[4:], data[nalStart:nalEnd])
				info.VPS = nal
			case nalType == 33:
				info.HasSPS = true
				nal := make([]byte, 4+(nalEnd-nalStart))
				nal[3] = 1
				copy(nal[4:], data[nalStart:nalEnd])
				info.SPS = nal
			case nalType == 34:
				info.HasPPS = true
				nal := make([]byte, 4+(nalEnd-nalStart))
				nal[3] = 1
				copy(nal[4:], data[nalStart:nalEnd])
				info.PPS = nal
			}
		}
		pos, scLen = nextPos, nextSC
	}
	return info
}

// ensureH265AnnexBKeyHasParamSets guarantees every HEVC IRAP keyframe carries inline VPS->SPS->PPS
// in canonical RFC 7798 / ITU-T H.265 order before slice NALUs.
func ensureH265AnnexBKeyHasParamSets(data []byte, cachedVPS, cachedSPS, cachedPPS []byte) ([]byte, bool, []byte, []byte, []byte) {
	info := inspectH265AnnexB(data)
	vps, sps, pps := cachedVPS, cachedSPS, cachedPPS
	if len(info.VPS) > 0 {
		vps = info.VPS
	}
	if len(info.SPS) > 0 {
		sps = info.SPS
	}
	if len(info.PPS) > 0 {
		pps = info.PPS
	}
	isKey := info.HasIRAP
	if isKey && (!info.HasVPS || !info.HasSPS || !info.HasPPS) && len(vps) > 0 && len(sps) > 0 && len(pps) > 0 {
		out := make([]byte, 0, len(vps)+len(sps)+len(pps)+len(data))
		// Emit canonical VPS -> SPS -> PPS order first, then strip any duplicate param-set NALUs from data
		out = append(out, vps...)
		out = append(out, sps...)
		out = append(out, pps...)
		n := len(data)
		findStart := func(from int) (pos, scLen int) {
			for i := from; i+2 < n; i++ {
				if data[i] == 0 && data[i+1] == 0 {
					if data[i+2] == 1 {
						return i, 3
					}
					if i+3 < n && data[i+2] == 0 && data[i+3] == 1 {
						return i, 4
					}
				}
			}
			return -1, 0
		}
		pos, scLen := findStart(0)
		for pos >= 0 {
			nalStart := pos + scLen
			nextPos, nextSC := findStart(nalStart)
			nalEnd := n
			if nextPos >= 0 {
				nalEnd = nextPos
			}
			if nalStart+2 <= nalEnd {
				nalType := (data[nalStart] >> 1) & 0x3F
				if nalType != 32 && nalType != 33 && nalType != 34 {
					out = append(out, 0, 0, 0, 1)
					out = append(out, data[nalStart:nalEnd]...)
				}
			}
			pos, scLen = nextPos, nextSC
		}
		return out, true, vps, sps, pps
	}
	return data, isKey, vps, sps, pps
}
