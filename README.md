# Secret Keeper

ระบบ "สั่งเสีย" เปิดเผยความลับอัตโนมัติ (Automated Vault Revelation System)

## 📝 Overview

Secret Keeper คือระบบที่ทำงานร่วมกันระหว่าง Google Apps Script (GAS) และ LINE Official Account (OA) เพื่อจัดการ "Vault" (เอกสาร Google Docs และไฟล์แนบใน Google Drive) และจะทำการเปิดเผยข้อมูลเหล่านั้นให้กับผู้ติดต่อที่ไว้ใจ (Trusted Contacts) โดยอัตโนมัติ หากเจ้าของ Vault ไม่สามารถเช็กอิน (Check-in) ได้ภายในกรอบเวลาที่กำหนด

## 📂 Project Structure

คลังเก็บโค้ดนี้ประกอบด้วย:

- `secret_keeper.js`: โค้ดหลักของ Google Apps Script ที่จัดการการสร้าง Vault, ระบบตรวจสอบตามกำหนดเวลา (Scheduler), LINE Webhook, การแจ้งเตือนแบบรวมกลุ่ม (Batch Notification), และ Flex Messages
- `onboard.html`: ไฟล์ HTML แบบฟอร์มลงทะเบียน Vault ใหม่ รองรับการรับ `ownerLineId` จาก LINE, ตรวจสอบไฟล์แนบ Google Drive และมีระบบปิดหน้าจออัตโนมัติ
- `CloudRun/index.js` และ `CloudRun/package.json`: โค้ด Node.js (Proxy Service) สำหรับนำไป Deploy บน Google Cloud Functions หรือ Cloud Run เพื่อเป็น Proxy รับ-ส่ง LINE Webhook ไปยัง GAS ได้อย่างเสถียร 100% (ตอบกลับ 200 OK ทันที)

## 👥 Target Audience

เอกสารนี้จัดทำขึ้นสำหรับนักพัฒนาหรือผู้ดูแลระบบที่ต้องการ:

- ติดตั้ง Google Apps Script ให้ทำงานเป็น Web App
- กำหนดค่า LINE Official Account (OA) และ Webhook
- จัดการระบบที่ต้องการการตรวจสอบ "การมีชีวิตอยู่" (Proof-of-Life) อย่างต่อเนื่อง
- รองรับการตั้งค่าสิทธิ์เข้าถึงแบบหลายผู้ใช้ (Multi-user/Family Whitelist)

## ⚙️ Prerequisites

- บัญชี Google ที่สามารถเข้าถึง Google Drive, Google Sheets, Gmail และ Google Apps Script
- LINE Official Account และสิทธิ์เข้าถึง LINE Developers Console
- (ทางเลือก) Google Cloud Project ที่เปิดใช้งาน Billing Account สำหรับ Cloud Functions/Cloud Run Proxy

## 🗺️ System Diagram

ระบบ Secret Keeper มี Flow การทำงานหลัก 3 ขั้นตอน: การสร้าง, การตรวจสอบ (พร้อมระบบ Escalation Warning 2 ระดับ), และการเปิดเผยข้อมูล

```mermaid
flowchart TD
    Start([User เริ่มใช้งานผ่าน LINE]) --> CheckWhitelist{LINE User ID<br/>อยู่ใน Whitelist?}
    
    CheckWhitelist -->|ไม่| Reject[แสดงข้อความปฏิเสธ<br/>พร้อมแสดง LINE User ID<br/>สำหรับนำไปเพิ่มใน Script Properties]
    Reject --> End1([จบ])
    
    CheckWhitelist -->|ใช่| Register[User ส่งคำสั่ง 'register' หรือ 'create']
    Register --> CheckActive{มี Vault<br/>ACTIVE อยู่แล้ว?}
    
    CheckActive -->|"ใช่ (พิมพ์ register)"| ShowActive[แสดง Flex Message:<br/>คุณมี Vault อยู่แล้ว<br/>+ ปุ่มสร้างใหม่ / ดูรายการ]
    CheckActive -->|"ไม่ (หรือพิมพ์ create)"| OpenWeb[เปิด Web App พร้อม<br/> ownerLineId ใน parameter]
    
    ShowActive --> End1
    
    OpenWeb --> FillForm[กรอกข้อมูล Vault:<br/>- ชื่อ Vault / เนื้อหาหลัก<br/>- Trusted Contacts Email<br/>- Check-in Days / Grace Hours<br/>- URL/ID ไฟล์แนบ Google Drive]
    
    FillForm --> CreateVault[สร้าง Vault<br/>Status: ACTIVE<br/>บันทึก lastCheckinISO]
    
    CreateVault --> DailyCheck[scheduledCheck<br/>ทำงานตามกำหนดเวลา]
    
    DailyCheck --> CalcTime[คำนวณเวลาผันผ่านของ Vault]
    
    CalcTime --> CheckOverdue{เกินกำหนด<br/>checkinDays?}
    
    CheckOverdue -->|ไม่เกิน| WaitNext[รอรอบตรวจสอบถัดไป]
    WaitNext --> DailyCheck
    
    CheckOverdue -->|เกิน| CheckStatus{สถานะปัจจุบัน?}
    
    CheckStatus -->|ACTIVE| SendReminder[1️⃣ ส่ง REMINDER Batch Push<br/>- LINE Flex Message<br/>- Email พร้อม Check-in Links<br/>เปลี่ยนสถานะ: REMINDER]
    SendReminder --> DailyCheck
    
    CheckStatus -->|REMINDER| CheckGrace{เกินระยะเวลา<br/>Grace Hours?}
    
    CheckGrace -->|ยังไม่เกิน| WaitGrace[รอจนครบ Grace Hours]
    WaitGrace --> DailyCheck
    
    CheckGrace -->|เกิน Grace| SendFinalWarning[2️⃣ ส่ง FINAL WARNING Batch Push<br/>- LINE Flex Final Warning<br/>- Email เตือนโอกาสสุดท้าย<br/>เปลี่ยนสถานะ: FINAL_WARNING]
    SendFinalWarning --> DailyCheck
    
    CheckStatus -->|FINAL_WARNING| CheckFinalGrace{เกิน Final Grace<br/>12 ชั่วโมง?}
    
    CheckFinalGrace -->|ยังไม่เกิน| WaitFinal[รอจนครบ Final Grace]
    WaitFinal --> DailyCheck
    
    CheckFinalGrace -->|เกิน Final Grace| ActivateVault[🚨 ACTIVATE VAULT<br/>Status: ACTIVATED]
    
    ActivateVault --> ShareDoc[แชร์ Google Doc เอกสารหลักให้ Trustees]
    ShareDoc --> ShareFiles{มีไฟล์แนบ?}
    
    ShareFiles -->|มี| ShareFolder[แชร์ Folder/File Google Drive ให้ Trustees]
    ShareFiles -->|ไม่มี| SendEmail
    
    ShareFolder --> SendEmail[ส่ง อีเมลหา Trustees พร้อมลิงก์เอกสารและไฟล์แนบ]
    
    SendEmail --> NotifyOwner[ส่งแจ้งเตือนฉุกเฉินถึงเจ้าของ Vault<br/>- Email & LINE Alert<br/>- แนะนำขั้นตอนยกเลิกการแชร์ทันที]
    
    NotifyOwner --> UpdateNotified[บันทึก timestamp<br/>activatedNotified ใน Sheet]
    
    UpdateNotified --> End2([จบ: Vault ถูกเปิดใช้งานเรียบร้อย])

    subgraph CheckinFlow [กระบวนการ Check-in]
        UserResponse[User ตอบกลับ Check-in] --> CheckinMethod{ช่องทาง Check-in}
        CheckinMethod -->|LINE คำสั่ง checkin| ResetAll["ต่ออายุทุก Vault ACTIVE/REMINDER/FINAL_WARNING<br/>ของผู้ใช้ใน Whitelist (Shared Check-in)"]
        CheckinMethod -->|Email/Web Fallback Link| ResetOne[ต่ออายุ Vault เฉพาะรายการที่ระบุ]
        ResetAll --> ResetStatus[เปลี่ยนสถานะเป็น ACTIVE<br/>อัปเดต lastCheckinISO<br/>เคลียร์ lastReminderISO & activatedNotified]
        ResetOne --> ResetStatus
        ResetStatus --> DailyCheck
    end

    style Start fill:#e1f5e1
    style Register fill:#bbdefb
    style CreateVault fill:#c8e6c9
    style DailyCheck fill:#fff9c4
    style SendReminder fill:#ffccbc
    style SendFinalWarning fill:#fca5a5
    style ActivateVault fill:#ef5350,color:#fff
    style ShareDoc fill:#ef9a9a
    style SendEmail fill:#ef9a9a
    style NotifyOwner fill:#f87171,color:#fff
    style End2 fill:#ffcdd2
    style ResetAll fill:#a5d6a7
    style ResetOne fill:#a5d6a7
```

## 🛠️ Installation and Deployment Steps

### Google Apps Script

1. **Deploy โค้ด**

    - สร้างโปรเจกต์ Google Apps Script ใหม่
    - คัดลอกเนื้อหาในไฟล์ `secret_keeper.js` และ `onboard.html` ไปวางในไฟล์โค้ด (.gs) และไฟล์ HTML (.html) ใน Apps Script Editor ตามลำดับ
    - Deploy โค้ดเป็น Web App โดยเลือกสิทธิ์การเข้าถึงเป็น "Anyone" และบันทึก URL ของ Web App ไว้ (เช่น `https://script.google.com/macros/s/DEPLOY_ID/exec`)

2. **ตั้งค่าตัวแปรใน Script Properties (สำคัญ)**

    ใน Apps Script Editor ไปที่ Project Settings (รูปเฟือง) > Script Properties เพื่อตั้งค่าตัวแปรดังต่อไปนี้:

    | Property Key | คำอธิบาย | ตัวอย่างค่า |
    |--------------|-------------|----------------|
    | `LINE_CHANNEL_ACCESS_TOKEN` | Token สำหรับ Push Message และ Reply (จาก LINE Developers Console) | xxxxxxxxxxxxxxxx |
    | `LINE_CHANNEL_SECRET` | Secret Key สำหรับการยืนยัน Webhook (ทางเลือก) | xxxxxxxxxxxxxxxx |
    | `ADMIN_EMAIL` | อีเมลแอดมิน (ใช้ในการส่งอีเมลและรับแจ้งเตือนระบบ) | admin@example.com |
    | `BASE_WEBAPP_URL` | URL ของ Web App ที่ Deploy ไว้ในขั้นตอนที่ 1 | `https://script.google.com/macros/s/DEPLOY_ID/exec` |
    | `EMAIL_SENDER_NAME` | ชื่อผู้ส่งอีเมลที่แสดงใน Gmail (เช่น "Secret Keeper Bot") | Secret Keeper |
    | `LINE_user_ID` | LINE User ID ของผู้ใช้ที่ได้รับอนุญาต **(รองรับหลาย ID คั่นด้วย comma `,` เช่น `U111...,U222...`)** เพื่อทำ Whitelist / Family Shared Check-in | Uxxxxxxxxxxxx,Uyyyyyyyyyyyy |

3. **ตั้งค่า LINE OA Webhook**

    ใน LINE Developers Console ไปที่เมนู Messaging API:

    - นำ URL ของ Web App ที่ได้จากขั้นตอนที่ 1 (หรือ URL Proxy จากขั้นตอนที่ 5) มาใส่ในช่อง Webhook URL
    - ตรวจสอบให้แน่ใจว่าได้เปิดใช้งาน **Use Webhook**

4. **ตั้งค่า Trigger (การตรวจสอบตามกำหนดเวลา)**

    ใน Apps Script Editor ไปที่เมนู Triggers (รูปนาฬิกา):

    - เพิ่ม Trigger ใหม่:
        - Choose which function to run: `scheduledCheck`
        - Select event source: Time-driven
        - Select type of time based trigger: Hour timer
        - Select hour interval: Every 12 hours (แนะนำ 12 ชั่วโมงเพื่อความแม่นยำในการตรวจ Grace Time)

5. **(ทางเลือกเสริมที่แนะนำ) การใช้ Cloud Functions/Cloud Run เป็น Proxy สำหรับ Webhook**

    เนื่องจาก LINE Webhook มี Timeout ที่เข้มงวด หากส่งเข้า Google Apps Script โดยตรงอาจเกิดความไม่เสถียร (HTTP 500 หรือ LINE ส่งซ้ำ) สามารถใช้ Proxy Service ที่เตรียมไว้ในโฟลเดอร์ `CloudRun/` ทำหน้าที่รับ Webhook แล้วส่ง 200 OK กลับ LINE ทันที

    ไฟล์ที่เกี่ยวข้องในโฟลเดอร์ `CloudRun/`:

    - `CloudRun/index.js`
    - `CloudRun/package.json`

    ขั้นตอน:

    - แก้ไขค่า `GAS_WEBAPP_URL` ใน `CloudRun/index.js` ให้เป็น URL ของ GAS Web App ที่ได้จากขั้นตอนที่ 1
    - Deploy ไปยัง Google Cloud Functions (Runtime: Node.js 20+, Entry point: `lineWebhookProxy`) หรือ Cloud Run Service
    - นำ URL Endpoint ของ Proxy ที่ได้มาตั้งค่าใน Webhook URL ใน LINE Developers Console แทน

## 📊 Data Structure

เมื่อรันระบบครั้งแรก ระบบจะสร้าง Google Sheet ชื่อ `VaultIndex` ขึ้นมาโดยอัตโนมัติ โดยมีโครงสร้างคอลัมน์ดังนี้:

| Index (0-based) | Column Header | Description |
|-----------------|---------------|-------------|
| 0 | `vaultId` | ID เฉพาะของ Vault (เช่น `VAULT-uuid...`) |
| 1 | `ownerEmail` | อีเมลของเจ้าของ Vault (GAS deployer) |
| 2 | `ownerLineId` | User ID ของ LINE เจ้าของ Vault |
| 3 | `docId` | ID ของ Google Doc เอกสารหลัก |
| 4 | `docUrl` | URL ของ Google Doc เอกสารหลัก |
| 5 | `filesFolderId` | ID ของ ไฟล์ หรือ โฟลเดอร์ สำหรับไฟล์แนบใน Google Drive (ถ้ามี) |
| 6 | `trustees` | รายชื่ออีเมลผู้ติดต่อที่ไว้ใจ (คั่นด้วย comma `,`) |
| 7 | `checkinDays` | กำหนดรอบเช็กอิน (หน่วย: วัน) |
| 8 | `graceHours` | ระยะเวลาผ่อนผัน (หน่วย: ชั่วโมง) |
| 9 | `lastCheckinISO` | วันที่/เวลาเช็กอินล่าสุด (ISO Format) |
| 10 | `status` | สถานะ Vault (`ACTIVE`, `REMINDER`, `FINAL_WARNING`, `ACTIVATED`, `DEACTIVATED`) |
| 11 | `createdAt` | วันที่สร้าง Vault |
| 12 | `lastReminderISO` | วันที่/เวลาที่ส่งการแจ้งเตือนครั้งล่าสุด (ISO Format) |
| 13 | `activatedNotified` | Timestamp เมื่อเจ้าของได้รับแจ้งเตือนหลัง Vault ถูก ACTIVATED (ป้องกันการแจ้งเตือนซ้ำ) |

### การย้ายข้อมูล (Migration) — สำหรับ Sheet เดิม

- หากมีไฟล์ `VaultIndex` เดิมอยู่แล้ว ให้เพิ่มคอลัมน์ใหม่ชื่อ `activatedNotified` ที่ตำแหน่งคอลัมน์สุดท้าย (คอลัมน์ที่ 14 / Index 13)
- เว้นว่างค่าเริ่มต้นไว้ ระบบจะถือว่า Vault ยังไม่ได้แจ้งเจ้าของจนกว่าจะมี timestamp ถูกบันทึกเมื่อเปิดเผยความลับ

## 💬 LINE Commands & Interaction

ระบบรองรับคำสั่งข้อความและ Postback Action ผ่าน LINE ดังนี้:

| Command | Type | Description |
|---------|------|-------------|
| `register` / `create` | Text | เริ่มต้นสร้าง Vault ใหม่ หากมี Vault ที่ ACTIVE อยู่แล้ว ระบบจะแสดง Flex Message แนะนำเมนูสร้างใหม่หรือขอดูรายการ |
| `checkin` | Text / Postback | เช็กอินยืนยันตัวตน และรีเซ็ตเวลาสำหรับ **ทุก Vault** ของผู้ใช้ใน Whitelist (Shared Check-in) |
| `list` | Text / Postback | แสดงรายการ Vault ทั้งหมดที่เปิดใช้งานอยู่ พร้อมปุ่มทางลัดสำหรับยกเลิก |
| `deactivate` | Text | แสดง Flex Message เลือก Vault ที่ต้องการยกเลิกการทำงาน (เปลี่ยนสถานะเป็น `DEACTIVATED`) |
| ข้อความอื่นๆ / `help` | Text | แสดง Flex Message เมนูหลัก (Main Menu) พร้อมปุ่มลัด Register, Check-in, List |

### 🔐 Multi-user Authorization & Shared Check-in
- บัญชี LINE ที่ยังไม่ได้เพิ่มใน `LINE_user_ID` จะได้รับข้อความแจ้งเตือนปฏิเสธ พร้อม **แสดง LINE User ID ของตนเอง** เพื่อให้คัดลอกนำไปเพิ่มใน Script Properties ได้สะดวก
- ผู้ใช้ที่อยู่ใน Whitelist สามารถใช้ฟีเจอร์ **Shared Check-in** ร่วมกันได้ โดยการกดเช็กอิน 1 ครั้ง จะทำการต่ออายุให้กับทุก Vault ของสมาชิกในกลุ่ม Whitelist ทันที

## 📧 Emergency Notifications & Escalation System

ระบบใช้กระบวนการแจ้งเตือนและผ่อนผันแบบ **2 ระดับ (Escalation Warning System)** พร้อมระบบแจ้งเตือนแบบรวมกลุ่ม (Batch Processing):

1. **ระดับที่ 1 — REMINDER (เมื่อครบกำหนด `checkinDays`)**:
   - ระบบจะรวบรวม Vault ทั้งหมดของผู้ใช้ที่เกินกำหนด ส่งการแจ้งเตือนแบบ Batch (1 Flex Message และ 1 Email รวมลิงก์ของทุก Vault)
   - สถานะ Vault จะเปลี่ยนเป็น `REMINDER` และบันทึก `lastReminderISO`

2. **ระดับที่ 2 — FINAL WARNING (เมื่อพ้น `graceHours`)**:
   - หากยังไม่มีการเช็กอินจนครบระยะผ่อนผัน (`graceHours`) ระบบจะส่งการแจ้งเตือนฉุกเฉินระดับสูงสุด (Final Warning) เพื่อให้โอกาสสุดท้ายภายใน 12 ชั่วโมงก่อนเปิดเผยข้อมูล
   - สถานะ Vault จะเปลี่ยนเป็น `FINAL_WARNING`

3. **ระดับที่ 3 — ACTIVATED (เมื่อพ้น 12 ชั่วโมงหลัง Final Warning)**:
   - แชร์ Google Doc เอกสารหลัก และ ไฟล์/โฟลเดอร์แนบ ให้กับ Trustees ผ่าน Google Drive API
   - ส่งอีเมลแจ้ง Trustees พร้อมลิงก์เอกสารและไฟล์แนบ
   - **แจ้งเตือนฉุกเฉินถึงเจ้าของ Vault (Email & LINE Alert)**: แจ้งเจ้าของว่า Vault ถูกเปิดเผยแล้ว พร้อม **คำแนะนำในการยับยั้งฉุกเฉิน (Emergency Revocation)** โดยให้เจ้าของรีบเข้า Google Drive เพื่อยกเลิกการแชร์ (Stop sharing) ทันทีหากเป็นการเปิดเผยโดยไม่ตั้งใจ
   - บันทึก timestamp `activatedNotified` เพื่อป้องกันการส่งแจ้งเตือนซ้ำ