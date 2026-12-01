"use strict";

function determineFinalStatus({ isStopping, joinedCount, requestedQuota, isGuildFull, isBotQuarantined, statusReason }) {
    if (isStopping) {
        return {
            finalStatus: "INTERRUPTED",
            statusReason: "หยุดการทำงานชั่วคราวเนื่องจากบอทปิดระบบ (Graceful Shutdown) พร้อมกลับมาทำงานต่อเมื่อระบบเริ่มใหม่"
        };
    }
    if (joinedCount >= requestedQuota && requestedQuota > 0) {
        return {
            finalStatus: "COMPLETED",
            statusReason: null
        };
    }
    if (isBotQuarantined) {
        return {
            finalStatus: "FAILED",
            statusReason: statusReason || "โทเคนบอทถูกกักกันชั่วคราว (Quarantined)"
        };
    }
    if (isGuildFull) {
        return {
            finalStatus: "SERVER_FULL",
            statusReason: "เซิร์ฟเวอร์ปลายทางมีสมาชิกเต็มแล้ว"
        };
    }
    if (joinedCount > 0) {
        return {
            finalStatus: "PARTIAL",
            statusReason: "สมาชิกที่พร้อมดึงในระบบหมดแล้วก่อนถึงเป้าหมาย"
        };
    }
    return {
        finalStatus: "FAILED",
        statusReason: statusReason || "ไม่สามารถดึงสมาชิกเข้าเซิร์ฟเวอร์ได้ตามเป้าหมาย (ไม่มีสมาชิกที่พร้อมดึงหรือเกิดข้อผิดพลาด)"
    };
}

function formatFinalStatusSummary({ finalStatus, joinedCount, alreadyCount, failedCount }) {
    let statusPrefix = "ดึงสมาชิกเข้าสำเร็จ";
    if (finalStatus === "SERVER_FULL") {
        statusPrefix = "หยุดทำงาน (เซิร์ฟเวอร์เต็ม)";
    } else if (finalStatus === "FAILED") {
        statusPrefix = "เกิดข้อผิดพลาด";
    } else if (finalStatus === "PARTIAL") {
        statusPrefix = "ดึงเข้าสำเร็จบางส่วน";
    } else if (finalStatus === "INTERRUPTED") {
        statusPrefix = "หยุดชั่วคราวเพื่อรีสตาร์ต (พร้อมทำต่ออัตโนมัติ)";
    }

    return `${statusPrefix} **${Number(joinedCount).toLocaleString("th-TH")}** คน` +
        (alreadyCount > 0 ? ` | อยู่ในเซิร์ฟแล้ว **${Number(alreadyCount).toLocaleString("th-TH")}** คน` : "") +
        (failedCount > 0 ? ` | ไม่สำเร็จ **${Number(failedCount).toLocaleString("th-TH")}** คน` : "");
}

module.exports = {
    determineFinalStatus,
    formatFinalStatusSummary
};
