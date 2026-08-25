/**
 * ===================================================================
 *  DENIUS MD5 API - V8.0 - PHANTOM BALANCE
 *  Admin: @DENIUS09
 *  
 *  FIX CHÍNH: KHÔNG DỰ ĐOÁN XỈU LIÊN TỤC
 *  - Cân bằng trọng số Tài/Xỉu dựa trên lịch sử thực tế
 *  - Phát hiện bẫy xỉu (nhà cái dụ)
 *  - Tăng độ nhạy pattern 1-1, 2-2
 *  - Học thích ứng nhanh hơn
 * ===================================================================
 */

const express = require('express');
const cors = require('cors');
const axios = require('axios');
const NodeCache = require('node-cache');

// ============================================================
// CẤU HÌNH
// ============================================================
const PORT = process.env.PORT || 8000;
const ADMIN = '@DENIUS09';
const API_VERSION = '8.0.0';
const SOURCE_URL = 'https://wtxmd52.tele68.com/v1/txmd5/sessions';
const CACHE_TTL = 2.0;

const app = express();
const cache = new NodeCache({ stdTTL: CACHE_TTL });

app.use(cors());
app.use(express.json());

// ============================================================
// STATE
// ============================================================
const state = {
    lich_su: [],
    dang_cho: null,
    tong_so: 0,
    so_dung: 0,
    so_sai: 0,
    last_processed_session: null,
    memory: {
        pattern_history: [],
        consecutive_wrong: 0,
        last_prediction: null,
        noise_level: 0.4,
        // Thống kê để cân bằng
        tai_count: 0,
        xiu_count: 0,
        // Lịch sử 20 dự đoán gần nhất để phát hiện bias
        recent_predictions: [],
        // Cờ phát hiện bẫy xỉu
        xiu_trap_detected: false,
    }
};

// ============================================================
// HÀM TIỆN ÍCH
// ============================================================
const TAI = 'TÀI';
const XIU = 'XỈU';

function formatSide(s) {
    if (!s) return TAI;
    const up = s.toUpperCase();
    if (up === 'T' || up === 'TAI') return TAI;
    if (up === 'X' || up === 'XIU') return XIU;
    return TAI;
}

function isTai(s) { return formatSide(s) === TAI; }
function isXiu(s) { return formatSide(s) === XIU; }
function opposite(s) { return isTai(s) ? XIU : TAI; }

function calculateWinRate() {
    if (state.tong_so === 0) return null;
    return Math.round((state.so_dung / state.tong_so) * 1000) / 10;
}

function avg(arr) { return arr.length ? arr.reduce((a,b)=>a+b,0)/arr.length : 0; }
function stdDev(arr) {
    if (arr.length < 2) return 0;
    const m = avg(arr);
    return Math.sqrt(arr.reduce((s,v) => s + (v-m)**2, 0) / arr.length);
}

// ============================================================
// LẤY DỮ LIỆU
// ============================================================
async function fetchSource() {
    const cached = cache.get('source_data');
    if (cached) return cached;
    try {
        const response = await axios.get(SOURCE_URL, {
            timeout: 6000,
            headers: { 'Accept': 'application/json', 'User-Agent': `DENIUS-API/${API_VERSION}` }
        });
        cache.set('source_data', response.data);
        return response.data;
    } catch (error) {
        console.error('❌ Source fetch failed:', error.message);
        throw error;
    }
}

function normalizeSessions(data) {
    const raw = data.list || [];
    const result = [];
    for (const item of raw) {
        if (!item.id) continue;
        const resultValue = (item.resultTruyenThong || '').toUpperCase();
        if (!['TAI', 'XIU'].includes(resultValue)) continue;
        result.push({
            id: item.id,
            result: resultValue,
            dices: item.dices || [],
            point: item.point || (item.dices ? item.dices.reduce((a,b)=>a+b,0) : 0)
        });
    }
    result.sort((a,b) => a.id - b.id);
    return result;
}

// ============================================================
// PHÂN TÍCH CẤU TRÚC CẦU (NÂNG CẤP)
// ============================================================

function buildBlocks(results) {
    if (!results || results.length === 0) return [];
    const blocks = [];
    let cur = results[0], len = 1;
    for (let i = 1; i < results.length; i++) {
        if (results[i] === cur) len++;
        else {
            blocks.push({ side: cur, length: len });
            cur = results[i];
            len = 1;
        }
    }
    blocks.push({ side: cur, length: len });
    return blocks;
}

function detectPattern(blocks) {
    if (blocks.length < 2) {
        return { type: 'UNKNOWN', signature: 'UNKNOWN', side: null, length: 0, confidence: 0, maturity: 0 };
    }

    const last = blocks[blocks.length - 1];
    const prev = blocks[blocks.length - 2];
    const recent = blocks.slice(-8);
    const lengths = recent.map(b => b.length);
    const sides = recent.map(b => b.side);

    // --- 1. Bệt (BET) - NÂNG CẤP: phát hiện sớm hơn ---
    if (last.length >= 3) {
        const avgLen = avg(lengths);
        const zScore = avgLen > 0 ? (last.length - avgLen) / (stdDev(lengths) || 1) : 0;
        if (zScore > 0.4 || last.length >= 4) {
            return {
                type: 'BET',
                signature: `BET_${last.side}_${last.length}`,
                side: last.side,
                length: last.length,
                confidence: Math.min(0.88, 0.5 + (last.length - 2) * 0.08),
                maturity: Math.min(0.92, 0.3 + (last.length - 2) * 0.09)
            };
        }
    }

    // --- 2. Cầu 1-1 (xen kẽ) - TĂNG ĐỘ NHẠY ---
    if (recent.length >= 3 && lengths.every(l => l === 1)) {
        const isAlt = sides.every((s, i) => i === 0 || s !== sides[i-1]);
        if (isAlt) {
            const confidence = Math.min(0.90, 0.5 + (recent.length - 2) * 0.06);
            const maturity = Math.min(0.88, 0.3 + (recent.length - 2) * 0.07);
            return {
                type: 'XENKE_1_1',
                signature: '1-1',
                side: sides[sides.length - 1],
                length: recent.length,
                confidence,
                maturity
            };
        }
    }

    // --- 3. Cầu 2-2 - TĂNG ĐỘ NHẠY ---
    if (recent.length >= 3 && lengths.every(l => l === 2)) {
        const isAlt = sides.every((s, i) => i === 0 || s !== sides[i-1]);
        if (isAlt) {
            return {
                type: 'CAU_2_2',
                signature: '2-2',
                side: sides[sides.length - 1],
                length: recent.length,
                confidence: 0.80,
                maturity: 0.75
            };
        }
    }

    // --- 4. Cầu 3-3 ---
    if (recent.length >= 4 && lengths.every(l => l === 3)) {
        const isAlt = sides.every((s, i) => i === 0 || s !== sides[i-1]);
        if (isAlt) {
            return {
                type: 'CAU_3_3',
                signature: '3-3',
                side: sides[sides.length - 1],
                length: recent.length,
                confidence: 0.85,
                maturity: 0.80
            };
        }
    }

    // --- 5. Cầu 2-1-2 ---
    if (recent.length >= 5) {
        const b = recent.slice(-5);
        if (b[0].length === 2 && b[1].length === 1 && b[2].length === 2 &&
            b[3].length === 1 && b[4].length === 2) {
            const lastBlock = b[b.length - 1];
            return {
                type: 'CAU_2_1_2',
                signature: '2-1-2',
                side: lastBlock.side,
                length: 5,
                confidence: 0.80,
                maturity: 0.75
            };
        }
    }

    // --- 6. Cầu 1-2-1 ---
    if (recent.length >= 5) {
        const b = recent.slice(-5);
        if (b[0].length === 1 && b[1].length === 2 && b[2].length === 1 &&
            b[3].length === 2 && b[4].length === 1) {
            const lastBlock = b[b.length - 1];
            return {
                type: 'CAU_1_2_1',
                signature: '1-2-1',
                side: lastBlock.side,
                length: 5,
                confidence: 0.80,
                maturity: 0.75
            };
        }
    }

    // --- 7. Cầu 1-2-3 ---
    if (recent.length >= 3) {
        const last3 = lengths.slice(-3);
        if (last3[0] === 1 && last3[1] === 2 && last3[2] === 3) {
            return {
                type: 'CAU_1_2_3',
                signature: '1-2-3',
                side: sides[sides.length - 1],
                length: 3,
                confidence: 0.76,
                maturity: 0.70
            };
        }
    }

    // --- 8. Cầu 3-2-1 ---
    if (recent.length >= 3) {
        const last3 = lengths.slice(-3);
        if (last3[0] === 3 && last3[1] === 2 && last3[2] === 1) {
            return {
                type: 'CAU_3_2_1',
                signature: '3-2-1',
                side: sides[sides.length - 1],
                length: 3,
                confidence: 0.76,
                maturity: 0.70
            };
        }
    }

    // --- 9. Cầu đối xứng ---
    if (recent.length >= 5) {
        const half = Math.floor(recent.length / 2);
        let isSym = true;
        for (let i = 0; i < half; i++) {
            if (lengths[i] !== lengths[recent.length - 1 - i] ||
                sides[i] !== sides[recent.length - 1 - i]) {
                isSym = false;
                break;
            }
        }
        if (isSym) {
            return {
                type: 'DOI_XUNG',
                signature: 'PALINDROME',
                side: sides[sides.length - 1],
                length: recent.length,
                confidence: 0.74,
                maturity: 0.68
            };
        }
    }

    // --- 10. Hỗn hợp ---
    return {
        type: 'HON_HOP',
        signature: 'MIXED',
        side: last.side,
        length: last.length,
        confidence: 0.35,
        maturity: 0.3
    };
}

// ============================================================
// PHÂN TÍCH XU HƯỚNG
// ============================================================

function analyzeTrend(results, points) {
    if (!results || results.length < 8) {
        return { shortTerm: 0, longTerm: 0, momentum: 0, volatility: 0 };
    }

    const last10 = results.slice(-10);
    const tai10 = last10.filter(r => r === TAI).length;
    const shortTerm = (tai10 / 10) - 0.5;

    const last50 = results.slice(-50);
    const tai50 = last50.filter(r => r === TAI).length;
    const longTerm = (tai50 / last50.length) - 0.5;

    const prev10 = results.slice(-20, -10);
    const taiPrev10 = prev10.filter(r => r === TAI).length;
    const momentum = (tai10 - taiPrev10) / 10;

    const pointStd = points && points.length > 10 ? stdDev(points.slice(-20)) : 0;

    return { shortTerm, longTerm, momentum, volatility: pointStd };
}

// ============================================================
// PHÁT HIỆN BẪY XỈU (FIX CHÍNH)
// ============================================================

function detectXiuTrap(results, pattern) {
    if (!results || results.length < 15) return false;

    const blocks = buildBlocks(results);
    if (blocks.length < 3) return false;

    const last = blocks[blocks.length - 1];
    const prev = blocks[blocks.length - 2];

    // 1. Nếu đang có xu hướng xỉu quá dài
    const recentXiu = results.slice(-15).filter(r => r === XIU).length;
    if (recentXiu >= 10) {
        return true; // Bẫy xỉu: quá nhiều xỉu
    }

    // 2. Nếu cầu 1-1 đang dài và nghiêng về xỉu
    if (pattern.type === 'XENKE_1_1' && pattern.length >= 6) {
        const lastSide = results[results.length - 1];
        if (lastSide === XIU) {
            return true; // Cầu 1-1 dài đang nghiêng xỉu
        }
    }

    // 3. Nếu bệt xỉu dài (>=5) nhưng chưa có dấu hiệu bẻ
    if (last.side === XIU && last.length >= 5) {
        return true; // Bệt xỉu dài -> bẫy
    }

    // 4. Nếu tổng điểm gần đây thấp nhưng kết quả vẫn xỉu
    // (có thể đang bẫy)

    return false;
}

// ============================================================
// DỰ ĐOÁN CHÍNH (FIX CÂN BẰNG TÀI/XỈU)
// ============================================================

function predict(sessions) {
    if (!sessions || sessions.length < 6) {
        return { prediction: TAI, confidence: 50, reason: 'Chưa đủ dữ liệu' };
    }

    const results = sessions.map(s => s.result);
    const points = sessions.map(s => s.point);

    // 1. Phân tích cấu trúc cầu
    const blocks = buildBlocks(results);
    const pattern = detectPattern(blocks);

    // 2. Phân tích xu hướng
    const trend = analyzeTrend(results, points);

    // 3. Phát hiện bẫy xỉu
    const xiuTrap = detectXiuTrap(results, pattern);

    // 4. Phân tích tổng điểm
    const pointAvg = points.length > 0 ? avg(points.slice(-20)) : 0;
    const lastPoint = points.length > 0 ? points[points.length - 1] : 0;

    // 5. Xác định dự đoán cơ bản
    let basePrediction = null;
    let baseConfidence = 0;
    let reasonList = [];

    // --- Nếu phát hiện bẫy xỉu, ưu tiên TÀI ---
    if (xiuTrap) {
        basePrediction = TAI;
        baseConfidence = 68;
        reasonList.push('⚠️ Phát hiện bẫy xỉu → ưu tiên TÀI');
        state.memory.xiu_trap_detected = true;
    } else {
        state.memory.xiu_trap_detected = false;

        // Theo cấu trúc cầu
        if (pattern.type !== 'UNKNOWN' && pattern.type !== 'HON_HOP') {
            if (pattern.type === 'BET') {
                // Nếu bệt đang dài (>=5) và đang là Xỉu, có thể bẻ
                if (pattern.side === XIU && pattern.length >= 5) {
                    basePrediction = TAI;
                    baseConfidence = 68;
                    reasonList.push(`Bệt Xỉu dài (${pattern.length}) → bẻ sang TÀI`);
                } else {
                    basePrediction = pattern.side;
                    baseConfidence = pattern.confidence * 100;
                    reasonList.push(`Theo bệt ${pattern.side} (dài ${pattern.length})`);
                }
            } else if (pattern.type === 'XENKE_1_1') {
                // Nếu cầu 1-1 nghiêng Xỉu, dự đoán Tài
                if (pattern.side === XIU && pattern.length >= 3) {
                    basePrediction = TAI;
                    baseConfidence = 70;
                    reasonList.push(`Cầu 1-1 nghiêng Xỉu → TÀI`);
                } else {
                    basePrediction = opposite(pattern.side);
                    baseConfidence = pattern.confidence * 100;
                    reasonList.push(`Theo cầu 1-1 → ${opposite(pattern.side)}`);
                }
            } else if (pattern.type === 'CAU_2_2' || pattern.type === 'CAU_3_3') {
                // Nếu cầu 2-2 hoặc 3-3 đang nghiêng Xỉu, cân nhắc Tài
                const baseSide = opposite(pattern.side);
                if (baseSide === XIU && pattern.length >= 4) {
                    basePrediction = TAI;
                    baseConfidence = 68;
                    reasonList.push(`Cầu ${pattern.signature} nghiêng Xỉu → TÀI`);
                } else {
                    basePrediction = baseSide;
                    baseConfidence = pattern.confidence * 100;
                    reasonList.push(`Theo cầu ${pattern.signature} → ${baseSide}`);
                }
            } else {
                basePrediction = pattern.side;
                baseConfidence = pattern.confidence * 100;
                reasonList.push(`Theo cầu ${pattern.type}`);
            }
        } else {
            // Không có cấu trúc, dùng xu hướng và cân bằng
            const totalScore = trend.shortTerm * 0.6 + trend.longTerm * 0.4;
            // Kiểm tra nếu đang có quá nhiều Xỉu thì ưu tiên TÀI
            const recentXiuCount = results.slice(-10).filter(r => r === XIU).length;
            if (recentXiuCount >= 7) {
                basePrediction = TAI;
                baseConfidence = 65;
                reasonList.push(`Quá nhiều Xỉu gần đây (${recentXiuCount}/10) → TÀI`);
            } else {
                basePrediction = totalScore > 0 ? TAI : XIU;
                baseConfidence = 55 + Math.abs(totalScore) * 30;
                reasonList.push(`Không có cấu trúc rõ ràng → dùng xu hướng (${totalScore > 0 ? 'Tài' : 'Xỉu'})`);
            }
        }
    }

    // 6. Điều chỉnh dựa trên điểm cực đoan
    if (lastPoint >= 16) {
        basePrediction = XIU;
        baseConfidence = Math.max(60, baseConfidence * 1.1);
        reasonList.push('Tổng điểm cực đại (>=16) → Xỉu');
    } else if (lastPoint <= 5) {
        basePrediction = TAI;
        baseConfidence = Math.max(60, baseConfidence * 1.1);
        reasonList.push('Tổng điểm cực tiểu (<=5) → Tài');
    }

    // 7. Học thích ứng: điều chỉnh nếu đang sai liên tiếp
    if (state.memory.consecutive_wrong >= 2) {
        const oldPred = basePrediction;
        basePrediction = opposite(basePrediction);
        baseConfidence = Math.min(68, baseConfidence * 0.85);
        reasonList.push(`Đang sai liên tiếp (${state.memory.consecutive_wrong}) → đảo dự đoán (${oldPred} → ${basePrediction})`);
    }

    // 8. Cân bằng: nếu đang dự đoán Xỉu quá nhiều, ưu tiên Tài
    const recentPredictions = state.memory.recent_predictions;
    if (recentPredictions.length >= 5) {
        const xiuPredCount = recentPredictions.filter(p => p === XIU).length;
        if (xiuPredCount >= 4 && basePrediction === XIU) {
            basePrediction = TAI;
            baseConfidence = Math.max(60, baseConfidence);
            reasonList.push('Đang dự đoán Xỉu quá nhiều → chuyển sang TÀI');
        }
    }

    // 9. Giới hạn confidence
    const finalConfidence = Math.min(96, Math.max(45, Math.round(baseConfidence)));

    // Lưu vào memory
    state.memory.last_prediction = basePrediction;
    state.memory.recent_predictions.push(basePrediction);
    if (state.memory.recent_predictions.length > 20) {
        state.memory.recent_predictions = state.memory.recent_predictions.slice(-20);
    }

    if (pattern.type !== 'UNKNOWN') {
        state.memory.pattern_history.push({
            time: Date.now(),
            pattern: pattern.type,
            signature: pattern.signature,
            prediction: basePrediction,
            confidence: finalConfidence
        });
        if (state.memory.pattern_history.length > 200) {
            state.memory.pattern_history = state.memory.pattern_history.slice(-150);
        }
    }

    return {
        prediction: basePrediction,
        confidence: finalConfidence,
        reason: reasonList.join(' | '),
        pattern: pattern.type,
        xiuTrap: xiuTrap
    };
}

// ============================================================
// CẬP NHẬT LỊCH SỬ
// ============================================================

function processNewSessions(sessions) {
    if (!sessions || sessions.length === 0) return;
    const chronological = sessions.sort((a, b) => a.id - b.id);
    const latest = chronological[chronological.length - 1];
    const latestId = latest.id;

    if (state.last_processed_session === null) {
        state.last_processed_session = latestId - 1;
    }

    const newSessions = chronological.filter(s => s.id > state.last_processed_session);

    for (const session of newSessions) {
        if (state.dang_cho && state.dang_cho.phien === session.id) {
            const duDoan = state.dang_cho.du_doan;
            const ketQua = formatSide(session.result);
            const dung = (duDoan === ketQua);

            state.lich_su.push({
                phien: session.id,
                du_doan: duDoan,
                trang_thai: dung ? '✅' : '❌'
            });

            if (dung) {
                state.so_dung++;
                state.memory.consecutive_wrong = 0;
                state.memory.noise_level = Math.max(0.2, state.memory.noise_level - 0.02);
            } else {
                state.so_sai++;
                state.memory.consecutive_wrong++;
                state.memory.noise_level = Math.min(0.8, state.memory.noise_level + 0.02);
            }
            state.tong_so++;

            state.dang_cho = null;
        }
        state.last_processed_session = session.id;
    }
}

function createPrediction(sessions) {
    if (!sessions || sessions.length === 0) {
        return { phien: null, du_doan: TAI, trang_thai: '⏳' };
    }

    const chronological = sessions.sort((a, b) => a.id - b.id);
    const latest = chronological[chronological.length - 1];
    const nextSessionId = latest.id + 1;

    if (state.dang_cho && state.dang_cho.phien === nextSessionId) {
        return {
            phien: nextSessionId,
            du_doan: state.dang_cho.du_doan,
            trang_thai: '⏳'
        };
    }

    const result = predict(sessions);
    const duDoan = result.prediction;

    state.dang_cho = {
        phien: nextSessionId,
        du_doan: duDoan
    };

    console.log(`🔮 [V8.0] Phiên ${nextSessionId}: ${duDoan} (${result.confidence}%) - ${result.reason}`);
    console.log(`   📊 Cấu trúc: ${result.pattern} | Bẫy Xỉu: ${result.xiuTrap ? 'CÓ' : 'KHÔNG'}`);

    return {
        phien: nextSessionId,
        du_doan: duDoan,
        trang_thai: '⏳'
    };
}

// ============================================================
// API ENDPOINTS
// ============================================================

app.get('/', (req, res) => {
    res.json({
        status: 'ok',
        admin: ADMIN,
        api: 'DENIUS MD5 API',
        version: API_VERSION,
        description: 'Phantom Balance v8.0 - Không dự đoán Xỉu liên tục'
    });
});

app.get('/api/v1/md5', async (req, res) => {
    try {
        const data = await fetchSource();
        const sessions = normalizeSessions(data);
        if (!sessions || sessions.length === 0) {
            return res.status(503).json({ status: 'error', message: 'Không có dữ liệu' });
        }

        processNewSessions(sessions);
        const prediction = createPrediction(sessions);
        const winRate = calculateWinRate();
        const history = state.lich_su.slice(-20).reverse();

        const response = {
            phien: prediction.phien,
            du_doan: prediction.du_doan,
            trang_thai: prediction.trang_thai,
            win_rate: winRate === null ? '0%' : winRate + '%',
            lich_su: history
        };

        res.json(response);

    } catch (error) {
        console.error('❌ API error:', error);
        res.status(500).json({ status: 'error', message: error.message });
    }
});

app.get('/api/v1/md5/history', (req, res) => {
    res.json({
        admin: ADMIN,
        tong_so: state.tong_so,
        so_dung: state.so_dung,
        so_sai: state.so_sai,
        win_rate: calculateWinRate() === null ? '0%' : calculateWinRate() + '%',
        dang_cho: state.dang_cho,
        lich_su: state.lich_su.slice(-50).reverse()
    });
});

app.get('/api/v1/md5/stats', (req, res) => {
    res.json({
        admin: ADMIN,
        tong_so: state.tong_so,
        so_dung: state.so_dung,
        so_sai: state.so_sai,
        win_rate: calculateWinRate() === null ? '0%' : calculateWinRate() + '%',
        dang_cho: state.dang_cho,
        last_processed: state.last_processed_session,
        noise_level: state.memory.noise_level,
        consecutive_wrong: state.memory.consecutive_wrong,
        xiu_trap_detected: state.memory.xiu_trap_detected,
        recent_predictions: state.memory.recent_predictions.slice(-10)
    });
});

// ============================================================
// KHỞI ĐỘNG
// ============================================================

app.listen(PORT, () => {
    console.log(`\n🚀 DENIUS MD5 API v${API_VERSION} running on port ${PORT}`);
    console.log(`📡 Source: ${SOURCE_URL}`);
    console.log(`👑 Admin: ${ADMIN}`);
    console.log('\n📋 FORM API:');
    console.log('{');
    console.log('  "phien": 7007145,');
    console.log('  "du_doan": "TÀI",');
    console.log('  "trang_thai": "⏳",');
    console.log('  "win_rate": "64.8%",');
    console.log('  "lich_su": [');
    console.log('    {"phien": 7007144, "du_doan": "XỈU", "trang_thai": "✅"},');
    console.log('    {"phien": 7007143, "du_doan": "XỈU", "trang_thai": "❌"}');
    console.log('  ]');
    console.log('}');
    console.log('\n🧠 PHANTOM BALANCE v8.0 - FIX XỈU LIÊN TỤC:');
    console.log('   ✅ Phát hiện bẫy xỉu chủ động');
    console.log('   ✅ Cân bằng dự đoán Tài/Xỉu dựa trên lịch sử');
    console.log('   ✅ Tăng độ nhạy pattern 1-1, 2-2');
    console.log('   ✅ Điều chỉnh khi sai liên tiếp');
    console.log('   ✅ Ưu tiên TÀI khi phát hiện bẫy xỉu');
    console.log(`   ✅ Đang sẵn sàng!`);
});