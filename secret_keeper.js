// Version: 20261225
// Changes:
// - Added Local Computer Human-Activity Heartbeat endpoint (doPost action='heartbeat') with HEARTBEAT_SECRET verification, LockService concurrency protection, and guarded policy (renews ACTIVE/REMINDER only; never clears FINAL_WARNING).
// - Added auto-migrated Col 15 (lastCheckinSource: LINE, EMAIL, DEVICE:<name>, CREATED) and LINE 'status' command (Flex card).
// - Fixed LINE 'list'/'deactivate'/'status' filter to include REMINDER and FINAL_WARNING vaults alongside ACTIVE.
// - (20260812) Changed LINE push notifications to broadcast to ALL users in the LINE_user_ID whitelist (Reminders, Final Warnings, Activations), fixed Content-Type charset parsing in doPost, and trimmed LINE IDs in isAllowedUser.
// - (20260802) Added multi-user LINE authorization (comma-separated LINE_user_ID whitelist) with Shared Check-in across allowed family members, automatic UID display on unauthorized access, and ownerLineId forwarding from web onboarding.

/**
 * Secret Keeper - Apps Script (complete)
 * - Stores vaults (Google Doc) and index in a Sheet named "VaultIndex"
 * - LINE webhook: handle "register", "checkin", "status", "list", "deactivate", and postbacks
 * - Local Heartbeat endpoint: action="heartbeat" for macOS/Windows human-activity auto check-in
 * - Scheduled daily check: scheduledCheck -> activate vaults if overdue
 *
 * IMPORTANT:
 * - Set Script Properties: LINE_CHANNEL_ACCESS_TOKEN, LINE_CHANNEL_SECRET (optional), ADMIN_EMAIL, BASE_WEBAPP_URL, LINE_user_ID, EMAIL_SENDER_NAME, HEARTBEAT_SECRET (optional, required for local computer auto check-in)
 * - Deploy web app and set LINE webhook to the web app URL
 */

/* ---------- Utilities ---------- */
function getScriptProps() {
  return PropertiesService.getScriptProperties();
}
function getAllowedLineIds() {
  const rawAllowedIds = getScriptProps().getProperty('LINE_user_ID') || '';
  return rawAllowedIds.split(',').map(id => id.trim()).filter(Boolean);
}
function isAllowedUser(userId) {
  if (!userId) return false;
  const allowed = getAllowedLineIds();
  return allowed.includes(String(userId).trim());
}
function getSheet() {
  const ssName = 'VaultIndex';
  const files = DriveApp.getFilesByName(ssName);
  let ss;
  if (files.hasNext()) {
    const file = files.next();
    ss = SpreadsheetApp.open(file);
  } else {
    ss = SpreadsheetApp.create(ssName);
    // create header row
    const sh = ss.getActiveSheet();
    sh.appendRow([
      'vaultId','ownerEmail','ownerLineId','docId','docUrl','filesFolderId','trustees','checkinDays','graceHours', // เพิ่ม 'filesFolderId' ที่ index 5
      'lastCheckinISO','status','createdAt','lastReminderISO',
      'activatedNotified', // timestamp when owner was notified about ACTIVATED (prevents duplicates)
      'lastCheckinSource'  // NEW (Col 15): LINE, EMAIL, DEVICE:<name>, CREATED
    ]);
  }
  return ss.getActiveSheet();
}

/**
 * Ensures backward-compatible Col 15 header ('lastCheckinSource') exists on older Sheets.
 */
function ensureLastCheckinSourceHeader(sh, data) {
  if (!data || data.length === 0) return;
  if (!data[0][14]) {
    sh.getRange(1, 15).setValue('lastCheckinSource');
  }
}

/**
 * Constant-time string comparison for secret tokens.
 */
function constantTimeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length === 0 || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Returns true if vault is in an active/manageable lifecycle state.
 */
function isManageableVaultStatus(status) {
  return status === 'ACTIVE' || status === 'REMINDER' || status === 'FINAL_WARNING';
}

/**
 * Formats an ISO date string into Asia/Bangkok readable format for LINE Flex messages.
 */
function formatThaiTimestamp(isoString) {
  if (!isoString) return '-';
  try {
    const d = new Date(isoString);
    if (isNaN(d.getTime())) return String(isoString);
    return Utilities.formatDate(d, 'Asia/Bangkok', 'yyyy-MM-dd HH:mm') + ' ICT';
  } catch (e) {
    return String(isoString);
  }
}
function generateId(prefix){
  return prefix + '-' + Utilities.getUuid();
}

/**
 * Helper function to extract a valid Google Drive ID (file or folder) from a URL.
 * @param {string} urlOrId The URL or ID string.
 * @returns {string} The extracted Google Drive ID or null if invalid.
 */
function extractDriveId(urlOrId) {
  if (!urlOrId) return null;
  const match = urlOrId.match(/[-\w]{25,}/);
  return match ? match[0] : null;
}

/* ---------- Web App (HTML serve) ---------- */
function doGet(e) {
  // Check if this is an email/web fallback check-in request
  if (e.parameter.vaultId && e.parameter.email && e.parameter.action === 'checkin') {
    return handleWebCheckin(e);
  }
  
  // Default: serve simple HTML form for onboarding
  const template = HtmlService.createTemplateFromFile('onboard');
  template.ownerLineId = (e.parameter && e.parameter.ownerLineId) ? e.parameter.ownerLineId : '';
  const html = template.evaluate()
    .setTitle('Secret Keeper - Create Vault');
  return html;
}

/**
 * Handles web-based check-in request (used for email fallback link).
 */
function handleWebCheckin(e) {
  const vaultId = e.parameter.vaultId;
  const ownerEmail = decodeURIComponent(e.parameter.email);
  
  // Use checkinVault (which now handles email fallback logic correctly)
  const result = checkinVault(null, vaultId, ownerEmail); 
  
  if (result.ok) {
    return HtmlService.createHtmlOutput(
      `<div style="font-family: Arial, sans-serif; padding: 30px; text-align: center; background-color: #f7f9fc; border-radius: 8px; max-width: 400px; margin: 50px auto; box-shadow: 0 4px 8px rgba(0,0,0,0.1);">
         <h1 style="color: #38a169; font-size: 24px;">✅ Check-in สำเร็จ!</h1>
         <p style="color: #4a5568; margin-top: 15px;">Vault ID: <strong style="word-break: break-all;">${vaultId}</strong> ได้รับการต่ออายุเรียบร้อยแล้ว</p>
         <p style="color: #718096; font-size: 14px; margin-top: 20px;">คุณสามารถปิดหน้านี้ได้ทันที</p>
       </div>`
    ).setTitle('Check-in Success');
  } else {
    return HtmlService.createHtmlOutput(
      `<div style="font-family: Arial, sans-serif; padding: 30px; text-align: center; background-color: #f7f9fc; border-radius: 8px; max-width: 400px; margin: 50px auto; box-shadow: 0 4px 8px rgba(0,0,0,0.1);">
         <h1 style="color: #e53e3e; font-size: 24px;">❌ Check-in ล้มเหลว</h1>
         <p style="color: #4a5568; margin-top: 15px;">Vault ID: <strong style="word-break: break-all;">${vaultId}</strong></p>
         <p style="color: #e53e3e; font-weight: bold;">สาเหตุ: ${result.error}</p>
         <p style="color: #718096; font-size: 14px; margin-top: 20px;">กรุณาตรวจสอบ Vault Index หรือติดต่อผู้ดูแลระบบ</p>
       </div>`
    ).setTitle('Check-in Failed');
  }
}

/* ---------- Web App (form submission, LINE webhook, and Local Heartbeat) ---------- */
function doPost(e) {
  const lineWebhookProxyUrl = getScriptProps().getProperty('BASE_WEBAPP_URL');
  if (!e || !e.postData || !e.postData.contents) {
    return ContentService.createTextOutput('Error: Empty Request');
  }

  const contentType = (e.postData.type || '').toLowerCase();
  if (contentType.includes('application/json')) {
    let payload;
    try {
      payload = JSON.parse(e.postData.contents);
    } catch (err) {
      Logger.log('Invalid JSON payload in doPost: ' + err.message);
      return ContentService.createTextOutput('Error: Invalid JSON');
    }

    // 1. Local Computer Human-Activity Heartbeat Endpoint
    if (payload && payload.action === 'heartbeat') {
      const result = handleLocalHeartbeat(payload);
      return ContentService
        .createTextOutput(JSON.stringify(result))
        .setMimeType(ContentService.MimeType.JSON);
    }

    // 2. LINE Webhook Handling
    if (payload && payload.events && payload.events.length > 0) {
      payload.events.forEach(event => {
        Logger.log('LINE Event Type: ' + event.type);
        if (event.type === 'message' && event.message.type === 'text') {
          handleTextMessage(event.source.userId, event.replyToken, event.message.text, lineWebhookProxyUrl);
        } else if (event.type === 'postback') {
          handlePostback(event.source.userId, event.replyToken, event.postback.data);
        }
      });
      return ContentService.createTextOutput('OK'); // Return 200 OK for LINE
    }
  }
  return ContentService.createTextOutput('Error: Invalid Request');
}

/**
 * Handles local computer heartbeat check-in requests.
 * Guarded Policy:
 * - Requires valid HEARTBEAT_SECRET (min 16 chars) in Script Properties.
 * - Renews ACTIVE and REMINDER vaults for the target owner (defaults to first LINE_user_ID, or payload.ownerLineId if whitelisted).
 * - NEVER clears FINAL_WARNING (requires manual LINE or Email check-in).
 */
function handleLocalHeartbeat(payload) {
  const props = getScriptProps();
  const expectedSecret = (props.getProperty('HEARTBEAT_SECRET') || '').trim();
  const allowedLineIds = getAllowedLineIds();

  if (!expectedSecret || expectedSecret.length < 16) {
    Logger.log('[HEARTBEAT REJECTED] HEARTBEAT_SECRET is not set or too short (< 16 chars).');
    return { ok: false, error: 'Heartbeat is not configured on server (HEARTBEAT_SECRET missing or < 16 chars).' };
  }

  if (!payload || !constantTimeEqual(String(payload.token || '').trim(), expectedSecret)) {
    Logger.log('[HEARTBEAT REJECTED] Invalid token.');
    return { ok: false, error: 'Unauthorized: Invalid heartbeat token.' };
  }

  if (allowedLineIds.length === 0) {
    Logger.log('[HEARTBEAT REJECTED] LINE_user_ID is missing in Script Properties.');
    return { ok: false, error: 'Server misconfigured: LINE_user_ID is missing.' };
  }

  let targetLineId = allowedLineIds[0];
  if (payload.ownerLineId) {
    const requestedId = String(payload.ownerLineId).trim();
    if (!allowedLineIds.includes(requestedId)) {
      Logger.log('[HEARTBEAT REJECTED] Requested ownerLineId is not in LINE_user_ID whitelist: ' + requestedId);
      return { ok: false, error: 'Unauthorized: ownerLineId is not allowed.' };
    }
    targetLineId = requestedId;
  }

  const rawDevice = String(payload.device || 'Local-Computer');
  const deviceName = rawDevice.replace(/[^\w.\- ]/g, '').trim().substring(0, 40) || 'Local-Computer';

  return checkinByHeartbeat(targetLineId, deviceName);
}

/**
 * Updates ACTIVE and REMINDER vaults only (strictly skips FINAL_WARNING).
 */
function checkinByHeartbeat(lineId, deviceName) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    Logger.log('[HEARTBEAT BUSY] Could not acquire ScriptLock.');
    return { ok: false, error: 'Server busy, please retry later.' };
  }

  try {
    const sh = getSheet();
    const data = sh.getDataRange().getValues();
    ensureLastCheckinSourceHeader(sh, data);

    const nowISO = new Date().toISOString();
    const sourceTag = 'DEVICE:' + deviceName;
    let updatedCount = 0;
    let skippedFinalWarningCount = 0;

    for (let r = 1; r < data.length; r++) {
      const row = data[r];
      const vaultId = row[0];
      const rowLineId = String(row[2] || '').trim();
      const status = row[10];

      if (rowLineId !== lineId) continue;

      if (status === 'ACTIVE' || status === 'REMINDER') {
        sh.getRange(r + 1, 10).setValue(nowISO);    // lastCheckinISO (Col 10)
        sh.getRange(r + 1, 11).setValue('ACTIVE');  // status (Col 11)
        sh.getRange(r + 1, 13).setValue('');        // clear lastReminderISO (Col 13)
        sh.getRange(r + 1, 15).setValue(sourceTag); // lastCheckinSource (Col 15)
        Logger.log(`[HEARTBEAT CHECKIN] Vault ${vaultId} renewed by ${sourceTag} (prev status: ${status}).`);
        updatedCount++;
      } else if (status === 'FINAL_WARNING') {
        Logger.log(`[HEARTBEAT SKIP] Vault ${vaultId} is in FINAL_WARNING. Manual LINE/Email check-in required.`);
        skippedFinalWarningCount++;
      }
    }

    if (updatedCount > 0) {
      SpreadsheetApp.flush();
    }

    let message = `Heartbeat accepted from ${deviceName}. Updated ${updatedCount} vault(s).`;
    if (skippedFinalWarningCount > 0) {
      message += ` WARNING: ${skippedFinalWarningCount} vault(s) in FINAL_WARNING were NOT renewed — manual LINE/Email check-in required!`;
    }

    return {
      ok: true,
      updatedCount: updatedCount,
      skippedFinalWarningCount: skippedFinalWarningCount,
      device: deviceName,
      timestamp: nowISO,
      message: message
    };
  } finally {
    lock.releaseLock();
  }
}

function handleTextMessage(userId, replyToken, text, webAppUrl) {
  const sh = getSheet();
  const data = sh.getDataRange().getValues();
  
  // ตรวจสอบว่า Line ID ของผู้ส่งอยู่ใน Whitelist (LINE_user_ID) หรือไม่
  if (!isAllowedUser(userId)) {
      const msg = `ขออภัย บัญชี LINE ของคุณยังไม่ได้รับอนุญาตใช้งานระบบนี้\n\nLINE User ID ของคุณคือ:\n${userId}\n\n(กรุณานำ UID นี้ไปเพิ่มใน Script Properties > LINE_user_ID เพื่อเปิดใช้งาน)`;
      replyLine(replyToken, msg);
      return;
  }
  
  const input = text.toLowerCase().trim();

  // 1. ตรวจสอบสถานะ Vaults (Shared สำหรับกลุ่ม Whitelist, รวม ACTIVE / REMINDER / FINAL_WARNING)
  const activeVaults = data.slice(1).filter(row => isAllowedUser(row[2]) && isManageableVaultStatus(row[10]));
  
  if (input === 'register' || input === 'create') {
    // 1.1 ถ้ามี Vault ACTIVE อยู่แล้ว: แนะนำคำสั่ง create
    if (activeVaults.length > 0 && input === 'register') {
      const alreadyFlex = createAlreadyRegisteredFlex(activeVaults.length, webAppUrl);
      replyFlex(replyToken, alreadyFlex);
      return;
    }

    // 1.2 ถ้าพิมพ์ register (และยังไม่มี ACTIVE) หรือพิมพ์ create: ส่ง Flex Message ให้ลงทะเบียน
    const onboardUrl = `${webAppUrl}?ownerLineId=${userId}`;
    const registerFlex = createRegisterFlex(onboardUrl);
    // Use reply if triggered by user message, or push as before if preferred
    replyFlex(replyToken, registerFlex);
    
  } else if (input === 'checkin') {
    // 2. คำสั่ง checkin (LINE: Checkin ALL active vaults)
    const result = checkinByLineId(userId);
    replyLine(replyToken, result.message);
    
  } else if (input === 'status') {
    // 2.5 คำสั่ง status: แสดงสถานะ เวลาเช็กอินล่าสุด และช่องทาง (LINE / EMAIL / DEVICE)
    if (activeVaults.length === 0) {
      replyLine(replyToken, 'ไม่พบ Vault ที่กำลังทำงานอยู่ (ACTIVE / REMINDER / FINAL_WARNING)');
      return;
    }
    replyFlex(replyToken, createStatusFlex(activeVaults));

  } else if (input === 'list') {
    // 3. คำสั่ง list (ใหม่)
    if (activeVaults.length === 0) {
      const defaultFlex = createDefaultFlex(webAppUrl);
      replyFlex(replyToken, defaultFlex);
      return;
    }
    const listFlex = createListFlex(activeVaults);
    replyFlex(replyToken, listFlex);

  } else if (input === 'deactivate') {
    // 4. คำสั่ง deactivate (ใหม่)
    if (activeVaults.length === 0) {
      replyLine(replyToken, 'คุณไม่มี Vault ที่สามารถยกเลิกได้');
      return;
    }
    // ใช้ Flex Message เพื่อให้เลือก Vault ที่ต้องการยกเลิก
    const flexMsg = createDeactivationFlex(activeVaults);
    replyFlex(replyToken, flexMsg);

  } else {
    // 5. ข้อความอื่น ๆ -> Show default Flex with quick actions
    const defaultFlex = createDefaultFlex(webAppUrl);
    replyFlex(replyToken, defaultFlex);
  }
}

function handlePostback(userId, replyToken, data) {
  if (!isAllowedUser(userId)) {
    const msg = `ขออภัย บัญชี LINE ของคุณยังไม่ได้รับอนุญาตใช้งานระบบนี้\n\nLINE User ID ของคุณคือ:\n${userId}\n\n(กรุณานำ UID นี้ไปเพิ่มใน Script Properties > LINE_user_ID เพื่อเปิดใช้งาน)`;
    replyLine(replyToken, msg);
    return;
  }
  if (data === 'action=checkin') {
    const result = checkinByLineId(userId); // LINE: Checkin ALL active vaults
    replyLine(replyToken, result.message);
    return;
  } else if (data === 'action=status') {
    const sh = getSheet();
    const allData = sh.getDataRange().getValues();
    const activeVaults = allData.slice(1).filter(row => isAllowedUser(row[2]) && isManageableVaultStatus(row[10]));
    if (activeVaults.length === 0) {
      replyLine(replyToken, 'ไม่พบ Vault ที่กำลังทำงานอยู่');
    } else {
      replyFlex(replyToken, createStatusFlex(activeVaults));
    }
    return;
  } else if (data === 'action=list') {
    // Return the active vaults list as a Flex message when user taps the 'List' postback button
    const sh = getSheet();
    const allData = sh.getDataRange().getValues();
    const activeVaults = allData.slice(1).filter(row => isAllowedUser(row[2]) && isManageableVaultStatus(row[10]));
    if (activeVaults.length === 0) {
      const webAppUrl = getScriptProps().getProperty('BASE_WEBAPP_URL');
      replyFlex(replyToken, createDefaultFlex(webAppUrl));
    } else {
      replyFlex(replyToken, createListFlex(activeVaults));
    }
    return;
  } else if (data.startsWith('action=deactivate&vaultId=')) {
    const vaultId = data.split('=')[2];
    deactivateVault(vaultId, userId);
    replyLine(replyToken, `✅ Vault ID: ${vaultId} ถูกยกเลิก (DEACTIVATED) เรียบร้อยแล้ว`);
  }
}

function deactivateVault(vaultId, ownerLineId) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    Logger.log(`Deactivation failed: could not acquire lock for Vault ${vaultId}`);
    return false;
  }
  try {
    const sh = getSheet();
    const data = sh.getDataRange().getValues();
    
    for (let r = 1; r < data.length; r++) {
      const row = data[r];
      // Index 2: ownerLineId, Index 10: status (อนุญาตให้สมาชิกใน Whitelist ดำเนินการได้)
      if (row[0] === vaultId && isAllowedUser(row[2]) && isManageableVaultStatus(row[10])) {
        sh.getRange(r + 1, 11).setValue('DEACTIVATED'); // update status (Col 11)
        
        // *** BUG FIX: Force the Sheet to update immediately ***
        SpreadsheetApp.flush(); 
        
        Logger.log(`Vault ${vaultId} manually DEACTIVATED by ${ownerLineId}`);
        return true;
      }
    }
    Logger.log(`Deactivation failed: Vault ${vaultId} not found or not ACTIVE/REMINDER/FINAL_WARNING for Line ID: ${ownerLineId}`);
    return false;
  } finally {
    lock.releaseLock();
  }
}

function replyLine(replyToken, text) {
  const token = getScriptProps().getProperty('LINE_CHANNEL_ACCESS_TOKEN');
  if (!token) {
    Logger.log('LINE token missing for reply');
    return;
  }
  const payload = {
    replyToken: replyToken,
    messages: [{ type: 'text', text: text }]
  };
  const options = {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };
  UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', options);
}

/**
 * Reply with a Flex (or other structured) message using replyToken.
 * messageObject should be a valid LINE message object (e.g. { type: 'flex', altText: '...', contents: {...} })
 */
function replyFlex(replyToken, messageObject) {
  const token = getScriptProps().getProperty('LINE_CHANNEL_ACCESS_TOKEN');
  if (!token) {
    Logger.log('LINE token missing for reply (flex)');
    return;
  }
  const payload = {
    replyToken: replyToken,
    messages: [messageObject]
  };
  const options = {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };
  UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', options);
}

/**
 * Check-in function for LINE (updates ALL active/reminder/final_warning vaults in Whitelist).
 */
function checkinByLineId(lineId) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return { ok: false, message: 'ระบบกำลังประมวลผลอยู่ กรุณาลองใหม่อีกครั้งในอีกสักครู่' };
  }

  try {
    const sh = getSheet();
    const data = sh.getDataRange().getValues();
    ensureLastCheckinSourceHeader(sh, data);
    const nowISO = new Date().toISOString();
    let updatedCount = 0;
    
    // Index 10: status, Index 9: lastCheckinISO, Index 12: lastReminderISO
    for (let r = 1; r < data.length; r++) {
      const row = data[r];
      // Shared Check-in: เช็กอินให้ทุก Vault ที่เป็นของสมาชิกใน Whitelist
      if (isAllowedUser(row[2]) && isManageableVaultStatus(row[10])) {
        sh.getRange(r + 1, 10).setValue(nowISO); // update lastCheckinISO (Col 10)
        sh.getRange(r + 1, 11).setValue('ACTIVE'); // set status to ACTIVE (Col 11)
        sh.getRange(r + 1, 13).setValue('');    // clear lastReminderISO (Col 13)
        sh.getRange(r + 1, 14).setValue('');    // clear activatedNotified (Col 14)
        sh.getRange(r + 1, 15).setValue('LINE'); // lastCheckinSource (Col 15)
        Logger.log(`Vault ${row[0]} checked in by LINE ID: ${lineId}. LastCheckin updated to ${nowISO}`);
        updatedCount++;
      }
    }
    
    if (updatedCount > 0) {
      // *** BUG FIX: Force the Sheet to update immediately before returning success ***
      SpreadsheetApp.flush(); 
      return { ok: true, message: `เช็กอินสำเร็จ! Vault ทั้ง ${updatedCount} รายการของคุณถูกต่ออายุแล้ว` };
    } else {
      return { ok: false, message: 'ไม่พบ Vault ที่อยู่ในสถานะ ACTIVE, REMINDER หรือ FINAL_WARNING ให้เช็กอิน' };
    }
  } finally {
    lock.releaseLock();
  }
}

/**
 * Check-in function for Web/Email Fallback (updates a SINGLE specific vault).
 * @param {string | null} ownerLineId (Can be null if checking in via email)
 * @param {string} vaultId 
 * @param {string | null} ownerEmail (Can be null if checking in via LINE, but required for email checkin)
 * @returns {Object} {ok: boolean, error: string}
 */
function checkinVault(ownerLineId, vaultId, ownerEmail) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(15000)) {
    return { ok: false, error: 'ระบบกำลังประมวลผลอยู่ กรุณาลองใหม่อีกครั้ง' };
  }

  try {
    const sh = getSheet();
    const data = sh.getDataRange().getValues();
    ensureLastCheckinSourceHeader(sh, data);
    const nowISO = new Date().toISOString();
    
    console.log(`[CHECKIN ATTEMPT] Vault ID: ${vaultId}, Line ID: ${ownerLineId}, Email: ${ownerEmail}`);

    for (let r = 1; r < data.length; r++) {
      const row = data[r];
      const [
        id, email, lineId, docId, docUrl, filesFolderId, trusteesCSV,
        checkinDays, graceHours, lastCheckinISO, status, createdAt, lastReminderISO, activatedNotified
      ] = row;
      
      // 1. Validate ID
      if (id === vaultId) {
        // 2. Validate Ownership (must match either LINE ID or Email)
        if (lineId !== ownerLineId && email !== ownerEmail) {
           console.log(`[CHECKIN FAILED] Security alert: Attempted checkin on ${vaultId} with wrong credentials (Line: ${ownerLineId}, Email: ${ownerEmail})`);
           return { ok: false, error: 'Email/LINE ID verification failed: Owner mismatch.' };
        }
        
        // 3. Validate Status
        if (isManageableVaultStatus(status)) {
          // Update check-in time and status
          sh.getRange(r+1, 10).setValue(nowISO); // lastCheckinISO (Col 10)
          sh.getRange(r+1, 11).setValue('ACTIVE'); // status (Col 11)
          sh.getRange(r+1, 13).setValue(''); // Clear lastReminderISO (Col 13)
          sh.getRange(r+1, 14).setValue(''); // Clear activatedNotified (Col 14)
          sh.getRange(r+1, 15).setValue(ownerLineId ? 'LINE' : 'EMAIL'); // lastCheckinSource (Col 15)
          
          // *** BUG FIX: Force the Sheet to update immediately ***
          SpreadsheetApp.flush(); 

          console.log(`[CHECKIN SUCCESS] Vault ${vaultId} successfully checked in. Status reset to ACTIVE.`);
          return { ok: true, message: `Vault ${vaultId} ได้รับการยืนยันแล้ว!` };
        } else if (status === 'ACTIVATED') {
          console.log(`[CHECKIN FAILED] Vault ${vaultId} is already ACTIVATED and cannot be checked in.`);
          return { ok: false, error: `Vault ${vaultId} ถูกเปิดเผยไปแล้ว ไม่สามารถเช็กอินได้อีก!` };
        } else {
           console.log(`[CHECKIN FAILED] Vault ${vaultId} status is ${status}. Cannot check-in.`);
           return { ok: false, error: `Vault Status is ${status}. Cannot check-in.` };
        }
      }
    }

    console.log(`[CHECKIN FAILED] Vault ${vaultId} not found.`);
    return { ok: false, error: `ไม่พบ Vault ID: ${vaultId}` };
  } finally {
    lock.releaseLock();
  }
}

function submitVault(data) {
  const sh = getSheet();
  const nowISO = new Date().toISOString();
  
  const allowedLineIds = getAllowedLineIds();
  
  if (allowedLineIds.length === 0) {
      Logger.log('ERROR: LINE_user_ID is missing in Script Properties. Please set it.');
      return { ok: false, error: 'LINE_user_ID is missing. Cannot create Vault.' };
  }
  
  // Determine ownerLineId from submitted data or fallback to first allowed UID
  let targetOwnerLineId = (data && data.ownerLineId) ? data.ownerLineId : '';
  if (!targetOwnerLineId || !allowedLineIds.includes(targetOwnerLineId)) {
      targetOwnerLineId = allowedLineIds[0];
  }
  
  // 1. Create Google Doc
  const doc = DocumentApp.create(data.vaultTitle || 'Untitled Secret Vault');
  doc.getBody().setText(data.secretContent || 'No content provided.');
  const docId = doc.getId();
  const docUrl = doc.getUrl();
  
  // 2. Validate and get Files/Folder ID
  let filesFolderId = '';
  let filesFolderUrl = '';

  if (data.filesFolderUrlOrId) {
    const potentialId = extractDriveId(data.filesFolderUrlOrId);
    if (potentialId) {
      try {
        const resource = DriveApp.getFileById(potentialId) || DriveApp.getFolderById(potentialId);
        filesFolderId = resource.getId();
        filesFolderUrl = resource.getUrl();
      } catch (e) {
        Logger.log('Error validating Drive ID/URL: ' + e.message);
        return { ok: false, error: 'Invalid Drive File/Folder ID or URL. Please ensure it is accessible.' };
      }
    }
  }

  // 3. Record metadata in Sheet
  const newRow = [
    generateId('VAULT'),
    Session.getActiveUser().getEmail(), // ownerEmail (GAS deployer)
    targetOwnerLineId,
    docId,
    docUrl,
    filesFolderId, // Files/Folder ID
    data.trusteesCSV,
    Number(data.checkinDays) || 30,
    Number(data.graceHours) || 12,
    nowISO, // lastCheckinISO (current time)
    'ACTIVE', // status
    nowISO, // createdAt
    '', // lastReminderISO (empty)
    '', // activatedNotified (empty until owner is notified)
    'CREATED' // lastCheckinSource (Col 15)
  ];
  
  ensureLastCheckinSourceHeader(sh, sh.getDataRange().getValues());
  sh.appendRow(newRow);
  console.log(`[VAULT CREATED] New Vault ${newRow[0]}. Doc URL: ${docUrl}, Folder ID: ${filesFolderId}`);

  return { ok: true, docUrl: docUrl, filesFolderUrl: filesFolderUrl };
}

/* ---------- LINE Message Builders and Utils (UPDATED: Added createRegisterFlex) ---------- */

/**
 * Creates a Flex Message for initiating vault registration via Web App.
 * @param {string} url The Web App URL for registration.
 * @returns {Object} Line Flex Message object.
 */
function createRegisterFlex(url) {
  return {
    type: "flex",
    altText: "Secret Keeper: สร้าง Vault ใหม่",
    contents: {
      type: "bubble",
      header: {
        type: "box",
        layout: "vertical",
        contents: [
          {
            type: "text",
            text: "🔒 Secret Keeper",
            weight: "bold",
            size: "lg",
            color: "#FFFFFF",
            align: "center"
          }
        ],
        backgroundColor: "#1e293b",
        paddingAll: "12px"
      },
      body: {
        type: "box",
        layout: "vertical",
        contents: [
          {
            type: "text",
            text: "สร้าง Vault ใหม่",
            weight: "bold",
            size: "md"
          },
          {
            type: "text",
            text: "กดปุ่มด้านล่างเพื่อไปยังหน้าเว็บแอปและกรอกรายละเอียด Vault รวมถึง Trusted Contacts",
            wrap: true,
            margin: "md",
            color: "#4a5568",
            size: "sm"
          },
          {
            type: "separator",
            margin: "md"
          },
          {
            type: "button",
            style: "primary",
            color: "#00B900",
            margin: "md",
            action: {
              type: "uri",
              label: "✨ สร้าง Vault ใหม่",
              uri: url
            }
          },
          {
            type: "text",
            text: "หมายเหตุ: อาจต้องให้สิทธิ์ Google เมื่อเปิดหน้าเว็บครั้งแรก",
            wrap: true,
            size: "xxs",
            color: "#a0aec0",
            margin: "md"
          }
        ],
        spacing: "md",
        paddingAll: "12px"
      }
    }
  }
}

/**
 * Flex shown when user already has active vault(s) and tries to register
 */
function createAlreadyRegisteredFlex(activeCount, webAppUrl) {
  return {
    type: 'flex',
    altText: 'คุณมี Vault อยู่แล้ว',
    contents: {
      type: 'bubble',
      header: {
        type: 'box',
        layout: 'vertical',
        contents: [{ type: 'text', text: '📌 Vault ที่มีอยู่', weight: 'bold', color: '#FFFFFF', align: 'center' }],
        backgroundColor: '#0b74de',
        paddingAll: '12px'
      },
      body: {
        type: 'box',
        layout: 'vertical',
        contents: [
          { type: 'text', text: `คุณมี Vault ที่เปิดใช้งานอยู่ ${activeCount} รายการ`, weight: 'bold', size: 'md' },
          { type: 'text', text: 'คุณสามารถสร้าง Vault ใหม่หรือดูรายการ Vault ปัจจุบันได้โดยกดปุ่มด้านล่าง', wrap: true, margin: 'md', color: '#4a5568', size: 'sm' }
        ],
        spacing: 'md',
        paddingAll: '12px'
      },
      footer: {
        type: 'box',
        layout: 'horizontal',
        spacing: 'sm',
        contents: [
          { type: 'button', style: 'primary', color: '#00B900', action: { type: 'uri', label: 'สร้างใหม่', uri: webAppUrl } },
          { type: 'button', style: 'secondary', action: { type: 'postback', label: 'รายการ Vault', data: 'action=list', displayText: 'list' } }
        ],
        paddingAll: '12px'
      }
    }
  };
}

/**
 * Flex to list active vaults with a Deactivate action per item
 */
function createListFlex(activeVaults) {
  const items = activeVaults.slice(0, 12).map((row, idx) => {
    const vaultId = row[0];
    const docUrl = row[4] || '';
    const title = `Vault ${idx + 1}`;
    return {
      type: 'box',
      layout: 'horizontal',
      contents: [
        { type: 'text', text: title, weight: 'bold', size: 'sm', flex: 2 },
        { type: 'text', text: vaultId, size: 'sm', flex: 3, color: '#4a5568' },
        {
          type: 'button',
          style: 'secondary',
          action: { type: 'postback', label: 'ยกเลิก', data: `action=deactivate&vaultId=${vaultId}`, displayText: `ยกเลิก ${vaultId}` },
          flex: 2
        }
      ],
      spacing: 'sm',
      margin: 'sm'
    };
  });

  return {
    type: 'flex',
    altText: 'รายการ Vault ของคุณ',
    contents: {
      type: 'bubble',
      header: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: '📚 รายการ Vault', size: 'xl', weight: 'bold', color: '#FFFFFF' }], backgroundColor: '#1f2937', paddingAll: '12px' },
      body: { type: 'box', layout: 'vertical', contents: items, spacing: 'md', paddingAll: '12px' }
    }
  };
}

/**
 * Flex to show vault status, last check-in timestamp, and check-in source (LINE / EMAIL / DEVICE:xxx)
 */
function createStatusFlex(activeVaults) {
  const statusColors = {
    ACTIVE: '#16a34a',
    REMINDER: '#d97706',
    FINAL_WARNING: '#dc2626'
  };

  const items = activeVaults.slice(0, 10).map((row, idx) => {
    const vaultId = row[0];
    const lastCheckin = formatThaiTimestamp(row[9]);
    const status = row[10] || 'UNKNOWN';
    const source = row[14] || 'N/A';
    const color = statusColors[status] || '#4a5568';

    return {
      type: 'box',
      layout: 'vertical',
      spacing: 'xs',
      margin: idx === 0 ? 'none' : 'md',
      paddingAll: '10px',
      backgroundColor: '#f8fafc',
      cornerRadius: '8px',
      contents: [
        {
          type: 'box',
          layout: 'horizontal',
          contents: [
            { type: 'text', text: `Vault ${idx + 1}`, weight: 'bold', size: 'sm', flex: 2 },
            { type: 'text', text: status, weight: 'bold', size: 'xs', color: color, align: 'end', flex: 2 }
          ]
        },
        { type: 'text', text: `ID: ${vaultId}`, size: 'xxs', color: '#64748b', wrap: true },
        { type: 'text', text: `เช็กอินล่าสุด: ${lastCheckin}`, size: 'xs', color: '#334155', wrap: true },
        { type: 'text', text: `ช่องทาง: ${source}`, size: 'xs', color: '#0f766e', weight: 'bold', wrap: true }
      ]
    };
  });

  return {
    type: 'flex',
    altText: 'Secret Keeper: สถานะ Vault',
    contents: {
      type: 'bubble',
      header: {
        type: 'box',
        layout: 'vertical',
        contents: [{ type: 'text', text: '📡 สถานะ Vault & Heartbeat', size: 'md', weight: 'bold', color: '#FFFFFF', align: 'center' }],
        backgroundColor: '#0f172a',
        paddingAll: '12px'
      },
      body: {
        type: 'box',
        layout: 'vertical',
        contents: items,
        spacing: 'sm',
        paddingAll: '12px'
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        contents: [
          {
            type: 'button',
            style: 'primary',
            color: '#00B900',
            height: 'sm',
            action: { type: 'postback', label: '👍 เช็กอินตอนนี้ (LINE)', data: 'action=checkin', displayText: 'ฉันยังอยู่ (Check In)' }
          }
        ],
        paddingAll: '12px'
      }
    }
  };
}

/**
 * Default Flex shown for unknown messages, with quick actions: register, checkin, status, list
 */
function createDefaultFlex(webAppUrl) {
  return {
    type: 'flex',
    altText: 'Secret Keeper - เมนูหลัก',
    contents: {
      type: 'bubble',
      header: { type: 'box', layout: 'vertical', contents: [{ type: 'text', text: '🔏 Secret Keeper', size: 'xl', weight: 'bold', color: '#FFFFFF', align: 'center' }], backgroundColor: '#0f172a', paddingAll: '12px' },
      body: {
        type: 'box',
        layout: 'vertical',
        contents: [
          { type: 'text', text: 'ยินดีต้อนรับสู่ Secret Keeper', weight: 'bold', size: 'lg' },
          { type: 'text', text: 'เลือกเมนูที่ต้องการ:', wrap: true, margin: 'md', color: '#4a5568', size: 'sm' },
          { type: 'separator', margin: 'md' }
        ],
        spacing: 'md',
        paddingAll: '12px'
      },
      footer: {
        type: 'box',
        layout: 'vertical',
        spacing: 'sm',
        contents: [
          { type: 'button', style: 'primary', color: '#00B900', action: { type: 'uri', label: 'Register', uri: webAppUrl } },
          { type: 'button', style: 'secondary', action: { type: 'postback', label: 'Check-in', data: 'action=checkin', displayText: 'ฉันยังอยู่ (Check In)' } },
          { type: 'button', style: 'secondary', action: { type: 'postback', label: 'Status (ดู Heartbeat)', data: 'action=status', displayText: 'status' } },
          { type: 'button', style: 'secondary', action: { type: 'postback', label: 'List', data: 'action=list', displayText: 'ขอดูรายการ Vault' } }
        ],
        paddingAll: '12px'
      }
    }
  };
}

/**
 * [FUNCTION MODIFIED]
 * Creates a Flex Message for check-in reminder.
 * Now supports showing a count if multiple vaults are overdue.
 * @param {number} checkinDays - Check-in interval (used for display).
 * @param {number} graceHours - Grace period (used for display).
 * @param {string} sheetUrl - URL to the vault index sheet.
 * @param {number} [vaultCount=1] - The number of vaults that are overdue.
 * @returns {Object} Line Flex Message object.
 */
function createCheckinReminderFlex(checkinDays, graceHours, sheetUrl, vaultCount = 1) {
  
  // [NEW] Change text based on vault count
  const titleText = vaultCount > 1 
    ? `พบ Vault ${vaultCount} รายการ ที่ไม่พบการเช็กอิน`
    : `ไม่พบการเช็กอินของคุณ\nมานาน ${checkinDays} วัน`;
  
  return {
    type: "flex",
    altText: "Secret Keeper: Reminder Check-in",
    contents: {
      type: "bubble",
      header: {
        type: "box",
        layout: "vertical",
        contents: [
          {
            type: "text",
            text: "⚠️ แจ้งเตือนเช็กอิน ⚠️",
            weight: "bold",
            size: "xl",
            align: "center",
            color: "#FFFFFF"
          }
        ],
        backgroundColor: "#d32f2f",
        paddingAll: "20px"
      },
      body: {
        type: "box",
        layout: "vertical",
        contents: [
          {
            type: "text",
            text: titleText, // [MODIFIED] Use the new dynamic text
            wrap: true,
            margin: "md",
            align: "center",
            size: "lg"
          },
          {
            type: "text",
            text: `กรุณากด "ยังอยู่" ภายใน ${graceHours} ชั่วโมง ก่อนที่ระบบจะเผยแพร่เอกสารของคุณให้กับ Trusted Contacts`,
            wrap: true,
            color: "#e84e4e",
            size: "md",
            margin: "md",
            align: "center"
          }
        ],
        spacing: "md",
        paddingAll: "20px"
      },
      footer: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          {
            type: "button",
            style: "primary",
            color: "#30A900", // Green for positive action
            action: {
              type: "postback",
              label: "👍 ฉันยังอยู่ (Check In)",
              data: "action=checkin", // This data is handled by handlePostback
              displayText: "ฉันยังอยู่ (Check In)"
            },
            height: "sm"
          },
          {
            type: "button",
            style: "secondary",
            action: {
              type: "uri",
              label: "เปิดดู/แก้ไข เอกสาร",
              uri: sheetUrl // ใช้ URL ที่รับมา
            },
            height: "sm"
          }
        ]
      },
      styles: {
        body: {
          backgroundColor: "#fff7f7"
        },
        footer: {
          separator: true
        }
      }
    }
  };
}

/**
 * Creates a Flex Message for selecting a vault to deactivate.
 * @param {Array<Array<any>>} activeVaults Array of active vault rows.
 * @returns {Object} Line Flex Message object.
 */
function createDeactivationFlex(activeVaults) {
    const buttons = activeVaults.slice(0, 10).map((row, index) => { // Limit to 10 buttons (LINE constraint)
        const vaultId = row[0];
        // Column 3 is docId. Let's use the first 20 chars of docId as a title
        const vaultTitle = row[3] ? row[3].substring(0, 20) : 'Vault ' + (index+1); 
        return {
            type: "button",
            style: "secondary",
            action: {
                type: "postback",
                label: `ยกเลิก: ${vaultTitle}...`,
                data: `action=deactivate&vaultId=${vaultId}`,
                displayText: `ต้องการยกเลิก Vault ID: ${vaultId}`
            }
        };
    });

    const bodyContents = [
        {
            type: "text",
            text: "🔒 เลือก Vault ที่ต้องการยกเลิก",
            weight: "bold",
            size: "md"
        },
        {
            type: "text",
            text: "การยกเลิกจะเปลี่ยนสถานะเป็น DEACTIVATED และ Vault นั้นจะไม่ถูกตรวจสอบอีกต่อไป",
            wrap: true,
            size: "sm",
            margin: "md"
        }
    ];

    return {
        type: "flex",
        altText: "Secret Keeper: Deactivate Vault",
        contents: {
            type: "bubble",
            body: {
                type: "box",
                layout: "vertical",
                contents: bodyContents
            },
            footer: {
                type: "box",
                layout: "vertical",
                spacing: "sm",
                contents: buttons
            }
        }
    };
}

/**
 * [NEW] Creates a Flex Message for the FINAL WARNING before activation.
 * @param {string} sheetUrl - URL to the vault index sheet.
 * @param {number} finalGraceHours - The final hours left.
 * @param {number} [vaultCount=1] - The number of vaults.
 * @returns {Object} Line Flex Message object.
 */
function createFinalWarningFlex(sheetUrl, finalGraceHours, vaultCount = 1) {
  const titleText = vaultCount > 1 
    ? `Vault ${vaultCount} รายการ กำลังจะถูกเผยแพร่!`
    : `เอกสารความลับของคุณกำลังจะถูกเผยแพร่!`;
    
  return {
    type: "flex",
    altText: "🚨โอกาสสุดท้าย! ระบบกำลังจะเผยแพร่เอกสารของคุณ",
    contents: {
      type: "bubble",
      header: {
        type: "box",
        layout: "vertical",
        contents: [
          {
            type: "text",
            text: "🚨 โอกาสสุดท้าย! 🚨",
            weight: "bold",
            size: "xl",
            align: "center",
            color: "#FFFFFF"
          }
        ],
        backgroundColor: "#b91c1c", // Darker red for urgency
        paddingAll: "20px"
      },
      body: {
        type: "box",
        layout: "vertical",
        contents: [
          {
            type: "text",
            text: titleText,
            wrap: true,
            weight: "bold",
            margin: "md",
            align: "center",
            size: "lg",
            color: "#b91c1c"
          },
          {
            type: "text",
            text: `นี่คือการแจ้งเตือนครั้งสุดท้าย! เนื่องจากเลยระยะเวลา Grace Period มาแล้ว\n\nระบบจะทำการแชร์เอกสารของคุณให้ Trusted Contacts ภายใน ${finalGraceHours} ชั่วโมงข้างหน้า!`,
            wrap: true,
            color: "#4a5568",
            size: "md",
            margin: "lg",
            align: "center"
          }
        ],
        spacing: "md",
        paddingAll: "20px"
      },
      footer: {
        type: "box",
        layout: "vertical",
        spacing: "sm",
        contents: [
          {
            type: "button",
            style: "primary",
            color: "#000000", // Black for urgent contrast
            action: {
              type: "postback",
              label: "🛑 ฉันยังอยู่ (หยุดการเผยแพร่)",
              data: "action=checkin",
              displayText: "ฉันยังอยู่ (Check In)"
            },
            height: "sm"
          }
        ]
      },
      styles: {
        body: {
          backgroundColor: "#fef2f2"
        },
        footer: {
          separator: true
        }
      }
    }
  };
}

function sendLinePush(toLineUserId, payloadContent) {
  const token = getScriptProps().getProperty('LINE_CHANNEL_ACCESS_TOKEN');
  if (!token) {
    Logger.log('LINE token missing');
    return;
  }
  
  let payload;
  if (typeof payloadContent === 'string') {
    // Standard text message
    payload = {
      to: toLineUserId,
      messages: [{ type: 'text', text: payloadContent }]
    };
  } else {
    // Assume it's a Flex Message object (or other message object)
    payload = {
      to: toLineUserId,
      messages: [payloadContent]
    };
  }

  const options = {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  };
  const response = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', options);
  Logger.log('LINE Push Response: ' + response.getResponseCode() + ' Body: ' + response.getContentText());
}

/**
 * Broadcasts a LINE push message to all users in the whitelist
 */
function broadcastLinePush(payloadContent) {
  const allowedIds = getAllowedLineIds();
  allowedIds.forEach(id => {
    sendLinePush(id, payloadContent);
  });
}


/* ---------- Scheduler: daily check ---------- */
/**
 * [FUNCTION MODIFIED]
 * Scheduled check function.
 * - Activates fully overdue vaults (one by one, unchanged logic).
 * - [NEW] Collects all vaults needing reminders, groups them by user, 
 * and sends ONE notification (LINE/Email) per user.
 */
function scheduledCheck() {
  console.log('scheduledCheck started');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(30000)) {
    console.log('scheduledCheck skipped: could not acquire ScriptLock within 30s.');
    return;
  }

  try {
  const sh = getSheet();
  const props = getScriptProps();
  const data = sh.getDataRange().getValues();
  const now = new Date();
  const webAppUrl = props.getProperty('BASE_WEBAPP_URL');
  
  const SENDER_NAME = props.getProperty('EMAIL_SENDER_NAME') || 'Secret Keeper Default Sender'; 

  // [NEW] Collector object to group overdue vaults by user
  const usersToRemind = {};
  const usersForFinalWarning = {}; // For Final Warning state

  console.log(`Found ${data.length - 1} vaults to check.`);

  // Index mapping (0-based in data array):
  // 0:vaultId, 1:ownerEmail, 2:ownerLineId, 3:docId, 4:docUrl, 5:filesFolderId, 
  // 6:trustees, 7:checkinDays, 8:graceHours, 9:lastCheckinISO, 10:status, 11:createdAt, 12:lastReminderISO, 13:activatedNotified

  // --- [STEP 1: Main loop to process vaults] ---
  // This loop now handles ACTIVATION logic directly
  // and COLLECTS vaults that need reminders.
  for (let r = 1; r < data.length; r++) {
    try {
      const row = data[r];
      const vaultId = row[0];
      const ownerEmail = row[1];
      const ownerLineId = row[2];
      const docId = row[3];
      const docUrl = row[4];
      const filesFolderId = row[5]; 
      const trusteesCSV = row[6] || '';
      const checkinDays = Number(row[7]) || 30;
      const graceHours = Number(row[8]) || 12;
      const lastCheckinISO = row[9];
      const status = row[10]; // Status is at index 10
      const lastReminderISO = row[12];
      const activatedNotified = row[13]; // may be undefined for older rows
      
      // console.log(`Processing vault ${vaultId} with status: ${status}`);
      
      if (status !== 'ACTIVE' && status !== 'REMINDER' && status !== 'FINAL_WARNING') {
        // console.log(`Vault ${vaultId} status is ${status}. Skipping check.`);
        continue;
      }

      const lastCheckin = lastCheckinISO ? new Date(lastCheckinISO) : new Date(row[11]);
      const lastReminderTime = lastReminderISO ? new Date(lastReminderISO) : new Date(0);
      
      const millisThreshold = checkinDays * 24 * 60 * 60 * 1000;
      const millisGrace = graceHours * 60 * 60 * 1000;
      
      const checkinDeadlineTime = new Date(lastCheckin.getTime() + millisThreshold);
      const activationTime = new Date(lastCheckin.getTime() + millisThreshold + millisGrace);
      
      const overdue = now >= checkinDeadlineTime;
      const fullyOverdue = now >= activationTime;
      
      // console.log(`Vault ${vaultId}: lastCheckin=${lastCheckinISO}, overdue=${overdue}, fullyOverdue=${fullyOverdue}`);

      // **********************************************
      // 1. ACTIVATION LOGIC (overdue + grace period passed + final warning passed)
      // **********************************************
      const finalGraceHours = 12; // FINAL GRACE PERIOD (Hours)
      const finalActivationTime = new Date(lastReminderTime.getTime() + (finalGraceHours * 60 * 60 * 1000));
      const isFinalOverdue = now >= finalActivationTime;

      if (status === 'FINAL_WARNING' && isFinalOverdue) {
        
        console.log(`[ACTIVATE TRIGGER] Vault ${vaultId} is fully overdue after FINAL WARNING! Status: ${status}. Attempting activation...`);
        
        // --- [NEW] Start Retry Logic: Wrap all activation tasks in a try/catch
        try {
          const trustees = trusteesCSV.split(',').map(s => s.trim()).filter(Boolean);
          let filesUrl = '';
          
          if (trustees.length > 0) {
            // --- Task 1: Share Google Doc ---
            DriveApp.getFileById(docId).addEditors(trustees);
            console.log(`[DRIVE] Shared Doc ${docId} with ${trustees.length} trustees.`);
            
            // --- Task 2: Share Attachment Folder/File (if exists) ---
            if (filesFolderId) {
              try {
                const resource = DriveApp.getFileById(filesFolderId) || DriveApp.getFolderById(filesFolderId);
                resource.addEditors(trustees);
                filesUrl = resource.getUrl();
                console.log(`[DRIVE] Shared resource ${filesFolderId} with ${trustees.length} trustees.`);
              } catch (e) {
                console.log(`[DRIVE ERROR] Could not share resource ${filesFolderId}: ${e.message}`);
                // Re-throw the error to be caught by the main activation try/catch block
                throw new Error(`Failed to share Drive resource ${filesFolderId}: ${e.message}`);
              }
            }
            
            // --- Task 3: Send Email to Trustees ---
            let body = `ระบบ Secret Keeper (ระบบจัดส่งเอกสารสั่งเสีย/สั่งลา) ได้เปิดเผยเอกสารตามเงื่อนไขที่ตั้งไว้โดยเจ้าของ (Vault ID: ${vaultId}).\n\n`;
            body += `คุณสามารถเข้าดูที่ผู้สั่งเสียต้องการตาม **เอกสารข้อความหลัก** ได้ที่:\n${docUrl}\n\n`;
            if (filesUrl) {
              body += `**ไฟล์แนบทั้งหมด (PDF, VDO, รูปถ่าย, ฯฯ)** อยู่ที่นี่:\n${filesUrl}\n\n`;
            } else if (filesFolderId) {
               body += `**ไฟล์แนบทั้งหมด (PDF, VDO, รูปถ่าย, ฯฯ)** อยู่ที่นี่ (อาจต้องขอสิทธิ์เข้าถึง):\nhttps://drive.google.com/open?id=${filesFolderId}\n\n`;
            }
            body += `กฎหมายพินัยกรรมไทยกำหนดให้พินัยกรรมต้องเป็นเอกสารลายมือหรือเอกสารตามกฏหมายเท่านั้น \nไม่ได้ยอมรับวิดีโอหรือไฟล์ดิจิทัลเป็นรูปแบบพินัยกรรมที่ถูกต้องตามกฎหมาย`;
            const subject = `Secret Keeper (ระบบจัดส่งเอกสารสั่งเสีย/สั่งลา) - from ${ownerEmail || 'A'} is activated`;
            
            trustees.forEach(t => {
              try { 
                GmailApp.sendEmail(t, subject, body, { name: SENDER_NAME });
                console.log(`Email sent to Trustee: ${t} with sender name: ${SENDER_NAME}`);
              } catch(e){ 
                console.log(`[TRUSTEE ERROR] Failed to send email to ${t}: ${e.message}`);
                // Re-throw the error to stop the process and force a retry
                throw new Error(`Failed to send email to trustee ${t}: ${e.message}`);
              }
            });
          } else {
             console.log(`[TRUSTEE WARNING] Vault ${vaultId} has no trustees defined. Proceeding to notify owner.`);
          }
          
          // --- Task 4: Notify owner (Email + LINE) once only ---
          console.log(`[NOTIFY OWNER ATTEMPT] Checking if owner ${ownerEmail} was notified...`);
          if (!activatedNotified) {
            // Compose owner notification content (Thai) as requested
            const ownerSubject = `ALERT: Vault ID ${vaultId} ถูกเปิดเผยแล้ว (Activated)`;
            let ownerBody = `เรียน เจ้าของ Vault (${ownerEmail})\n\n`;
            ownerBody += `เอกสารความลับของคุณได้ถูก **เปิดเผย (Activated)** และแชร์ไปยังผู้ติดต่อที่ไว้ใจของคุณเรียบร้อยแล้ว เนื่องจากคุณไม่ได้ทำการ Check-in ภายในระยะเวลาที่กำหนด (${checkinDays} วัน + ${graceHours} ชั่วโมง)\n\n`;
            ownerBody += `--- ข้อมูล Vault ---\nVault ID: ${vaultId}\nสถานะ: ACTIVATED\nลิงก์ Google Doc: ${docUrl}\n`;
            if (filesFolderId) {
              ownerBody += `ลิงก์ Folder ไฟล์แนบ: https://drive.google.com/drive/folders/${filesFolderId}\n`;
            } else if (filesUrl) {
              ownerBody += `ลิงก์ Folder ไฟล์แนบ: ${filesUrl}\n`;
            } else {
              ownerBody += `ลิงก์ Folder ไฟล์แนบ: (ไม่มี)\n`;
            }
            ownerBody += `\nหากการเปิดเผยนี้เกิดจากความผิดพลาด/ไม่ได้ตั้งใจ: **อย่าตื่นตระหนก!** คุณยังมีโอกาสแก้ไขได้\n\n`;
            ownerBody += `1. เข้าไปยังลิงก์ Google Doc และ Folder ไฟล์แนบด้านบนทันที\n`;
            ownerBody += `2. ทำการ **ยกเลิกการแชร์ (Stop sharing)** สำหรับเอกสารและ Folder ไฟล์แนบทั้งหมด\n`;
            ownerBody += `3. หากทำได้ทันเวลา ผู้รับเอกสารดังกล่าวอาจจะยังไม่ได้เปิดอ่านข้อความของคุณ ความลับของคุณ "อาจจะ" ยังไม่ถูกอ่านแม้จะได้รับอีเมลแล้วก็ตาม\n\n---`;

            if (ownerEmail) {
                GmailApp.sendEmail(ownerEmail, ownerSubject, ownerBody, { name: SENDER_NAME });
                console.log(`Owner notified by email for Vault ${vaultId} (sender: ${SENDER_NAME})`);
            }
            if (getAllowedLineIds().length > 0) {
              const ownerAlertLineText = `🚨 ALERT: Vault ID ${vaultId} ถูกเปิดเผยแล้ว! เอกสารถูกแชร์ไปยังผู้ติดต่อที่ไว้ใจ\n\n❌ หากผิดพลาด: โปรดเข้า Drive และ **ยกเลิกการแชร์ทันที!** (ตรวจสอบ Email สำหรับคำแนะนำฉบับเต็ม)`;
              broadcastLinePush(ownerAlertLineText);
              console.log(`All allowed users notified by LINE for Vault ${vaultId}`);
            }

            // Mark as notified
            sh.getRange(r+1, 14).setValue(new Date().toISOString()); // Column 14 = activatedNotified
            console.log(`[STATUS UPDATE] activatedNotified flag set for Vault ${vaultId}.`);
          } else {
            console.log(`[NOTIFY SKIP] Owner ${ownerEmail} was already notified about ACTIVATED status.`);
          }

          // --- Task 5: Set final status ---
          sh.getRange(r+1, 11).setValue('ACTIVATED'); // Status is at Column 11
          console.log(`[STATUS UPDATE] Vault ${vaultId} final status set to ACTIVATED.`);

        } catch (activationError) {
          // *** [NEW] CATCH BLOCK FOR RETRY LOGIC ***
          console.log(`[ACTIVATION FAILED - WILL RETRY] Vault ${vaultId}. Error: ${activationError.message}. Status remains ${status}.`);
        }
        
      } 
      // **********************************************
      // 1.5 [NEW] FINAL WARNING LOGIC (Collects for batch processing)
      // **********************************************
      else if (fullyOverdue && (status === 'REMINDER' || (status === 'ACTIVE' && graceHours === 0))) {
        console.log(`[FINAL WARNING COLLECT] Vault ${vaultId} is fully overdue. Moving to FINAL_WARNING.`);
        
        const ownerId = ownerLineId || ownerEmail; 
        if (!ownerId) continue;

        if (!usersForFinalWarning[ownerId]) {
          usersForFinalWarning[ownerId] = {
            ownerLineId: ownerLineId,
            ownerEmail: ownerEmail,
            overdueVaults: [],
            docUrl: sh.getParent().getUrl()
          };
        }
        
        usersForFinalWarning[ownerId].overdueVaults.push({
          vaultId: vaultId,
          sheetRow: r + 1,
          finalGraceHours: finalGraceHours
        });
      }
      // **********************************************
      // 2. [MODIFIED] REMINDER LOGIC (Collects for batch processing)
      // **********************************************
      else if (overdue && status === 'ACTIVE') {
        
        const millisSinceLastReminder = now.getTime() - lastReminderTime.getTime();
        const reminderInterval = 24 * 60 * 60 * 1000; // 24 hours (or your desired interval)
        
        console.log(`[REMINDER CHECK] Vault ${vaultId}. Overdue: ${overdue}, Status: ${status}. Millis since last reminder: ${millisSinceLastReminder}`);
        
        if (millisSinceLastReminder > reminderInterval) {
          console.log(`[REMINDER COLLECT] Vault ${vaultId} is overdue. Collecting for user ${ownerLineId || ownerEmail}.`);
          
          // Use ownerLineId as the primary key, fallback to email if LINE ID is missing
          const ownerId = ownerLineId || ownerEmail; 
          
          if (!ownerId) {
             console.log(`[REMINDER SKIP] Vault ${vaultId} has no ownerLineId or ownerEmail. Cannot send reminder.`);
             continue;
          }

          // Initialize user object in the collector if it's the first time
          if (!usersToRemind[ownerId]) {
            usersToRemind[ownerId] = {
              ownerLineId: ownerLineId,
              ownerEmail: ownerEmail,
              overdueVaults: [], // Array to hold details of all overdue vaults
              docUrl: sh.getParent().getUrl() // Store sheet URL once
            };
          }
          
          // Add this vault's info to the user's list
          usersToRemind[ownerId].overdueVaults.push({
            vaultId: vaultId,
            checkinDays: checkinDays,
            graceHours: graceHours,
            sheetRow: r + 1 // Store the 1-based sheet row index for later update
          });

        } else {
           console.log(`[REMINDER SKIP] Vault ${vaultId}. Last reminder sent recently (${lastReminderTime.toISOString()}).`);
        }
      } else {
        // console.log(`Vault ${vaultId} is not overdue. No action taken.`);
      }
      
    } catch(err) {
      console.log('scheduledCheck row err on row ' + (r+1) + ': ' + err.message);
    }
  } // --- [END OF STEP 1: Main loop] ---


  // *************************************************************
  // [NEW] STEP 2: PROCESS BATCHED REMINDERS (AFTER LOOP)
  // *************************************************************
  // 2.1 Process Final Warnings first
  console.log(`[BATCH FINAL WARNINGS] Processing final warnings for ${Object.keys(usersForFinalWarning).length} users.`);
  for (const ownerId in usersForFinalWarning) {
    try {
      const userData = usersForFinalWarning[ownerId];
      const { ownerLineId, ownerEmail, overdueVaults, docUrl } = userData;
      const vaultCount = overdueVaults.length;
      if (vaultCount === 0) continue;

      const firstVault = overdueVaults[0]; 

      if (getAllowedLineIds().length > 0) {
        const flexMsg = createFinalWarningFlex(docUrl, firstVault.finalGraceHours, vaultCount);
        broadcastLinePush(flexMsg);
        console.log(`LINE Final Warning broadcasted to all allowed users for ${vaultCount} vaults.`);
      }
      
      if (ownerEmail) {
        let emailBody = `🚨 โอกาสสุดท้าย! ระบบ Secret Keeper กำลังจะเปิดเผยความลับของคุณ (${vaultCount} รายการ)\n\n`;
        emailBody += `เนื่องจากเลยระยะเวลา Grace Period มาแล้ว ระบบจะทำการแชร์เอกสารของคุณให้ Trusted Contacts ภายใน **${firstVault.finalGraceHours} ชั่วโมงข้างหน้า!**\n\n`;
        emailBody += `หากนี่คือความผิดพลาด (False Alarm) กรุณากดลิงก์ด้านล่างเพื่อยืนยันตัวตนด่วน:\n\n`;
        
        overdueVaults.forEach((vault, index) => {
          const checkinUrl = `${webAppUrl}?action=checkin&vaultId=${vault.vaultId}&email=${encodeURIComponent(ownerEmail)}`;
          emailBody += `ลิงก์หยุดการเผยแพร่ (Vault ${index + 1}: ${vault.vaultId}):\n${checkinUrl}\n\n`;
        });
        emailBody += `---`;

        const subject = `🚨 URGENT: FINAL WARNING - Secret Keeper (${vaultCount} Vaults)`;
        GmailApp.sendEmail(ownerEmail, subject, emailBody, { name: SENDER_NAME });
        console.log(`Email Final Warning sent to ${ownerEmail} for ${vaultCount} vaults`);
      }

      const nowISO = new Date().toISOString();
      overdueVaults.forEach(vault => {
        sh.getRange(vault.sheetRow, 11).setValue('FINAL_WARNING'); 
        sh.getRange(vault.sheetRow, 13).setValue(nowISO); 
      });
    } catch (err) {
      console.log(`[BATCH FINAL WARNING ERROR] Failed to process user ${ownerId}: ${err.message}`);
    }
  }

  // 2.2 Process standard reminders
  console.log(`[BATCH REMINDERS] Processing reminders for ${Object.keys(usersToRemind).length} users.`);
            
  for (const ownerId in usersToRemind) {
    try {
      const userData = usersToRemind[ownerId];
      const { ownerLineId, ownerEmail, overdueVaults, docUrl } = userData;
      const vaultCount = overdueVaults.length;

      if (vaultCount === 0) continue; // Should not happen, but good to check

      // We need *at least one* vault's info for the message (e.g., graceHours)
      const firstVault = overdueVaults[0]; 

      // 1. Primary Reminder: LINE Flex Message (One message for all)
      // The "Check In" button in this Flex triggers `checkinByLineId`,
      // which correctly checks in ALL vaults for that user.
      if (getAllowedLineIds().length > 0) {
        const flexMsg = createCheckinReminderFlex(
          firstVault.checkinDays, // Just use the first vault's info for display
          firstVault.graceHours,
          docUrl,
          vaultCount // [NEW] Pass the count
        );
        broadcastLinePush(flexMsg); // send Flex Message object
        console.log(`LINE Flex Reminder broadcasted to all allowed users for ${vaultCount} vaults.`);
      }
      
      // 2. Fallback/Secondary Reminder: Email (One email, multiple links)
      // This fulfills user requirement "แบบที่ 2"
      if (ownerEmail) {
        let emailBody = `ระบบ Secret Keeper (จัดส่งเอกสารสั่งเสีย/สั่งลา) ไม่พบการเช็กอินของคุณสำหรับ Vault ${vaultCount} รายการ\n\n`;
        emailBody += `⚠️ นี่คือการแจ้งเตือนฉุกเฉิน กรุณากดลิงก์ด้านล่างเพื่อยืนยันตัวตนของคุณภายใน **${firstVault.graceHours} ชั่วโมง** ก่อนที่เอกสารความลับจะถูกเปิดเผยก่อนเวลาอันควร:\n\n`;
        
        // [NEW] Add a link for EACH overdue vault
        overdueVaults.forEach((vault, index) => {
          const checkinUrl = `${webAppUrl}?action=checkin&vaultId=${vault.vaultId}&email=${encodeURIComponent(ownerEmail)}`;
          emailBody += `ลิงก์ยืนยันตัวตน (Vault ${index + 1}: ${vault.vaultId}):\n${checkinUrl}\n\n`;
        });

        emailBody += `(การคลิกลิงก์ใดลิงก์หนึ่ง จะเป็นการยืนยันตัวตนสำหรับ Vault นั้นๆ เท่านั้น)\n\n---`;

        const subject = `SECRET KEEPER: Emergency Check-in Reminder (${vaultCount} Vaults)`;
        GmailApp.sendEmail(ownerEmail, subject, emailBody, { name: SENDER_NAME });
        console.log(`Email Check-in Fallback sent to ${ownerEmail} for ${vaultCount} vaults with sender name: ${SENDER_NAME}`);
      }

      // 3. Update status for ALL processed vaults
      const nowISO = new Date().toISOString();
      overdueVaults.forEach(vault => {
        sh.getRange(vault.sheetRow, 11).setValue('REMINDER'); // Status (Col 11)
        sh.getRange(vault.sheetRow, 13).setValue(nowISO); // set lastReminderISO (Col 13)
      });
      console.log(`[STATUS UPDATE] ${vaultCount} vaults for user ${ownerId} set to REMINDER.`);

    } catch (err) {
      console.log(`[BATCH REMINDER ERROR] Failed to process user ${ownerId}: ${err.message}`);
    }
  } // --- [END OF STEP 2: Batch reminder loop] ---

  SpreadsheetApp.flush();
  console.log('scheduledCheck finished');
  } finally {
    lock.releaseLock();
  }
}


/* ---------- Admin utility: list vaults (for debugging) ---------- */
function listVaults() {
  const sh = getSheet();
  const data = sh.getDataRange().getValues();
  const out = [];
  // Index 10: status
  for (let r = 1; r < data.length; r++){
    out.push({
      vaultId: data[r][0],
      status: data[r][10], // Col K
      ownerLineId: data[r][2],
      lastCheckinISO: data[r][9], // Col J
      lastReminderISO: data[r][12], // Col M
      lastCheckinSource: data[r][14] || '' // Col O
    });
  }
  console.log(out);
  return out;
}