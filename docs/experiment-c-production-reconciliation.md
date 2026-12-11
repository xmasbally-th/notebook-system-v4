# ซ้อม migration ชุด C ตาม Supabase production

ตรวจ catalog วันที่ 11 ธันวาคม 2569 เวลาไทย บน Supabase production แบบอ่านอย่างเดียว ฐานซ้อม PostgreSQL 17.6 อยู่ใน Docker ที่ตั้ง `--network none` และใช้ข้อมูลจำลองทั้งหมด Vercel production ยังให้บริการจาก `205fe09` งานนี้ทำบน branch ในเครื่อง

## Migration และกฎการจอง

- Production มี 73 policies ใน `public` เทียบกับ 30 ในชุด C ก่อนแก้ พบ 47 ชื่อเฉพาะ production ตามตารางท้ายเอกสาร 45 ชื่อถูกถอดและ 2 ชื่อของ `notification_type_settings` ถูกเขียนใหม่ ชื่อที่ตรงกันแต่เงื่อนไขต่างกัน 4 รายการคือกฎสร้างและกฎเจ้าหน้าที่ใน `loanRequests` กับ `reservations` กฎเจ้าหน้าที่ใช้ผลบทบาทครั้งเดียวต่อคำสั่งจาก migration ของ C ทั้งสองฐานจบที่ 31 policies
- Ledger ของ production ที่ตรวจมี `20260911035413` และ schema เดิมผ่านการจัดการนอก ledger ด้วย การซ้อมใช้ฐานเดิม 33 ไฟล์แล้วนำรูปแบบตาราง grants นิยาม 73 policies และ 10 triggers จาก production มาจำลอง ก่อนรัน 17 migrations ของ C ตามเวลา ตั้งแต่ `20261127091227` ถึง `20261211075716` ห้ามสั่ง replay migration เดิมทั้งชุดบน production โดยอิงจำนวนแถวใน ledger
- ตัวตรวจการจองเดิมทำงานสองครั้งและใช้ขอบเขตเวลาต่างกัน ตัวที่มาก่อนในลำดับชื่อทำงานก่อนตัวล็อกอุปกรณ์ของ C จึงเก็บ `trg_check_reservation_overlap` ตัวเดียว ใช้เวลารับและคืนกรุงเทพฯ พร้อมตรวจเมื่อแก้เฉพาะคอลัมน์เวลา นัดที่จบพร้อมกับนัดถัดไปเริ่มทำได้ ช่วงที่ทับกับการจอง การยืมปกติ และการยืมพิเศษยังถูกกัน การตรวจ catalog ครั้งนี้พบการจองสถานะใช้งาน 0 รายการ
- ตรวจสถานะบัญชีตอนสร้างรายการจาก RPC ของเจ้าหน้าที่ด้วย บัญชีที่เคยผ่านการอนุมัติประเภทแต่ถูกพักต้องผ่านการอนุมัติบัญชีก่อนส่งมอบใหม่ รายการที่ส่งมอบไปแล้วรับคืนได้ตามปกติ
- เหลือ trigger แจ้งสถานะการจองเพียงตัวเดียว การเปลี่ยนสถานะหนึ่งครั้งสร้างการแจ้งเตือนในแอปหนึ่งรายการ แก้ search path ของ trigger แจ้งซ่อมเดิมเพื่อให้ทำงานจาก transaction ของ C และปรับ constraint ให้ยอมรับชนิดข้อความที่งานตามเวลาส่งจริง งานสำรองก่อนลบใช้ `deleted_by` ตามตารางจริง

## หลักฐานที่ซ้อม

| งาน | ผล |
| --- | --- |
| ชุดทดสอบ Node | 70/70 ผ่าน |
| SQL บนฐานสร้างใหม่ | 20/20 ผ่าน |
| SQL บนฐานจำลองตาม production | 10/10 ผ่าน รวมธุรกรรมพร้อมกัน สิทธิ์ Archive คิวแจ้งเตือน และกฎบัญชี |
| อัปเกรดข้อมูลเดิม 33 → 50 | เก็บ ID สถานะคิวและประวัติเดิม รับคืนรายการเดิมได้ ส่งมอบหลัง Admin อนุมัติประเภทได้ และการส่งซ้ำได้เลขรายการเดิมโดยมี outbox event เดียว |
| Next.js production build | ชุดส่งขึ้นและชุดย้อนกลับ build ผ่านทั้งคู่ บน Node 24.24.0 |
| QR ในแอปจริงที่เปิดจาก build ในเครื่อง | ทั้งสอง build กลับสู่อุปกรณ์และโหมดเคาน์เตอร์เดิม ผ่าน QR แบบ UUID และเลขครุภัณฑ์บน `localhost` และ `127.0.0.1` ใช้บัญชี OAuth จำลองกับ PKCE และอ่านอุปกรณ์ภายใต้สิทธิ์ของ PostgreSQL ที่อัปเกรดแล้ว |
| QR production | ทั้ง [Vercel เดิม](https://notebook-system-v4.vercel.app/) และ [โดเมนหลัก](https://loan.melimit.cc/) ตอบ 307 ไปหน้า Login บนชื่อเดิมพร้อมเลขครุภัณฑ์ หน้า Login ตอบ 200 อ้างอิงการทดสอบ Google จริงที่ผ่านบนแอปรุ่นปัจจุบันหลังเปลี่ยนโดเมนหลักตาม [บันทึกโดเมน](cloudflare-subdomain-rollout-plan.md#ทดสอบ-google-login-หลังสลับโดเมนหลัก) |

## ใช้ build ย้อนกลับเมื่อใด

ใช้ `codex/c-vercel-rollback` ที่ commit `b796631` สำหรับกลับไปยัง build ที่ตรึงไว้และรองรับ schema 50 โดยใช้ข้อมูลและคิวแจ้งเตือนหลังอัปเกรดต่อ โค้ดธุรกรรมอิงชุด C เดียวกัน จึงต้องใช้วิธีหยุดการเขียนและแก้ไปข้างหน้าหากต้นเหตุอยู่ในโค้ดธุรกรรมร่วมกัน รุ่นย้อนกลับปิดการลงทะเบียน Vercel Cron เพื่อให้เปิดงานตามเวลาเพียงชุดเดียวตามแผนปล่อย โดยยังมี endpoint ที่ใช้ยืนยันและเรียกเองได้

การซ้อมใช้ catalog ของตารางที่เกี่ยวข้องและข้อมูลสังเคราะห์ ยังต้องตรวจแผน migration กับสำเนา staging ที่เทียบ indexes, views, storage, cron และสภาพข้อมูลได้ครบ ก่อนปล่อยให้ทดสอบสแกนป้ายจริงและ Google OAuth จริงบนปลายทางทดสอบ จากนั้นทดสอบ Google บนโดเมนจริงทั้งสองชื่อทันทีหลังสลับ ตาม [แผนปล่อยและย้อนกลับ](experiment-c-vercel-release-plan.md)

## Policy เฉพาะ production ทั้ง 47 รายการ

| ตาราง | Policy | คำสั่ง | ผลพิจารณา |
| --- | --- | --- | --- |
| `data_backups` | `Admin can manage backups` | `ALL` | ใช้ `backups_all_admin` สำหรับผู้ดูแลที่ได้รับอนุมัติ |
| `departments` | `Admins can manage departments` | `ALL` | ใช้ `departments_all_admin` |
| `departments` | `Anyone can view active departments` | `SELECT` | ใช้ `departments_select_all` เพื่อให้หน้าลงทะเบียนอ่านหน่วยงานที่เปิดใช้งาน |
| `equipment` | `Admins can manage equipment` | `ALL` | ใช้ `equipment_all_admin` ที่สร้างให้ครบทั้งสองฐาน |
| `equipment` | `Admins can view all equipment` | `SELECT` | ใช้สิทธิ์อ่านของบัญชีที่อนุมัติและสิทธิ์ผู้ดูแลของชุด C |
| `equipment` | `Approved users can view equipment` | `SELECT` | ใช้ `equipment_select_approved` |
| `equipment` | `Public can view equipment` | `SELECT` | ปิดการอ่านโดยผู้ไม่เข้าสู่ระบบ หน้า QR และหน้ารายละเอียดเก็บปลายทางผ่านการล็อกอิน |
| `equipment` | `Staff can view all equipment` | `SELECT` | ใช้ `equipment_select_approved` ซึ่งครอบคลุมเจ้าหน้าที่ที่ได้รับอนุมัติ |
| `equipment` | `equipment_all_staff` | `ALL` | ให้เจ้าหน้าที่อ่านอุปกรณ์ได้ การจัดการรายการอุปกรณ์เป็นสิทธิ์ผู้ดูแล |
| `equipment_types` | `Admins can manage equipment types` | `ALL` | ใช้ `equip_types_all_admin` |
| `equipment_types` | `Anyone can view equipment types` | `SELECT` | ใช้ `equip_types_select_all` เพื่ออ่านหมวดหมู่สาธารณะ |
| `evaluations` | `Admin can delete evaluations` | `DELETE` | ใช้ `evaluations_all_admin` |
| `evaluations` | `Admin can view all evaluations` | `SELECT` | ใช้ `evaluations_all_admin` |
| `evaluations` | `Users can create evaluations` | `INSERT` | ใช้ `evaluations_insert_own` ซึ่งตรวจว่าใบยืมเป็นของผู้ประเมิน |
| `evaluations` | `Users can view own evaluations` | `SELECT` | ใช้ `evaluations_select_own` |
| `loanRequests` | `Admin can delete loan requests` | `DELETE` | ใช้ `loanrequests_all_staff` ภายใต้กฎและงานที่มีอยู่ของชุด C |
| `loanRequests` | `Staff can manage all loans` | `ALL` | ใช้ `loanrequests_all_staff` และบทบาทจากบัญชีที่อนุมัติ |
| `loanRequests` | `Staff can view all loans` | `SELECT` | ใช้ `loanrequests_all_staff` |
| `notification_type_settings` | `nts_admin_write` | `UPDATE` | แทนเงื่อนไขเดิมด้วยบทบาท Admin ที่ได้รับอนุมัติ และจำกัดคำสั่ง UPDATE |
| `notification_type_settings` | `nts_select_all` | `SELECT` | ตั้ง policy ชื่อเดิมให้อ่านได้เมื่อเข้าสู่ระบบ และตัดสิทธิ์ระดับตารางของ anon |
| `notifications` | `Admin can delete notifications` | `DELETE` | ใช้ `notifications_delete_admin` |
| `notifications` | `Staff can create notifications` | `INSERT` | ใช้ trigger ฝั่งฐานและการเขียนฝั่งเซิร์ฟเวอร์ |
| `notifications` | `notifications_insert_staff` | `INSERT` | ใช้ trigger ฝั่งฐานและการเขียนฝั่งเซิร์ฟเวอร์ |
| `notifications` | `notifications_insert_system` | `INSERT` | ตัดเงื่อนไข `WITH CHECK (true)` และคงการเขียนฝั่งเซิร์ฟเวอร์ |
| `profiles` | `Admins can delete profiles` | `DELETE` | ใช้วิธีปิดบัญชีผ่าน RPC เพื่อเก็บโปรไฟล์และประวัติ |
| `profiles` | `Admins can update profiles` | `UPDATE` | ใช้ `profiles_update_admin` และกฎคุ้มครองฟิลด์โปรไฟล์ |
| `profiles` | `Staff and Admins can view all profiles` | `SELECT` | ใช้ `profiles_select_staff` และสถานะบัญชีที่อนุมัติ |
| `profiles` | `Users can insert own profile` | `INSERT` | ให้ `auth.users` สร้างโปรไฟล์ผ่าน `handle_new_user` |
| `profiles` | `Users can update own profile` | `UPDATE` | ใช้ `profiles_update_own` พร้อม trigger ป้องกันฟิลด์สิทธิ์ |
| `profiles` | `Users can view own profile` | `SELECT` | ใช้ `profiles_select_own` เพื่อให้บัญชีที่รออนุมัติเข้าถึงโปรไฟล์ตัวเอง |
| `reservations` | `Admin can delete reservations` | `DELETE` | ใช้ `reservations_all_staff` และกระบวนการจัดการการจองของชุด C |
| `reservations` | `Staff can manage reservations` | `ALL` | ใช้ `reservations_all_staff` และบทบาทจากบัญชีที่อนุมัติ |
| `reservations` | `Staff can view all reservations` | `SELECT` | ใช้ `reservations_all_staff` |
| `reservations` | `Users can cancel own reservations` | `UPDATE` | ใช้ `reservations_update_own` โดยยืนยันเจ้าของทั้งก่อนและหลังเปลี่ยนสถานะ |
| `reservations` | `Users can create reservations` | `INSERT` | ใช้ `reservations_insert_own` สำหรับบัญชีที่อนุมัติและสถานะเริ่มต้น `pending` |
| `reservations` | `Users can view own reservations` | `SELECT` | ใช้ `reservations_select_own` |
| `special_loan_requests` | `Admin can manage special loans` | `ALL` | ใช้ `special_loans_all_admin` กับ workflow ผู้ดูแล |
| `special_loan_requests` | `Users can view active special loans` | `SELECT` | จำกัดข้อมูลยืมพิเศษที่เจ้าหน้าที่และผู้ดูแล ฐานยังตรวจช่วงเวลาที่ชนได้ |
| `staff_activity_log` | `Admin can delete activity logs` | `DELETE` | รักษา audit log จากการแก้ไขและลบผ่าน API ของผู้ใช้ |
| `staff_activity_log` | `Admin can view all activity logs` | `SELECT` | ใช้ `logs_read_staff` |
| `staff_activity_log` | `Staff can insert logs` | `INSERT` | ใช้ `logs_append_own_staff` สำหรับกิจกรรมปฏิบัติงานของตนเอง |
| `staff_activity_log` | `Staff can view own logs` | `SELECT` | ใช้ `logs_read_staff` สำหรับเจ้าหน้าที่และผู้ดูแลที่ได้รับอนุมัติ |
| `staff_activity_log` | `logs_all_staff` | `ALL` | จำกัดให้ใช้ `logs_read_staff` และ `logs_append_own_staff` |
| `system_config` | `Admins can update config` | `ALL` | ใช้ `system_config_admin_all` |
| `system_config` | `Anyone can view config` | `SELECT` | ใช้ `get_public_system_config()` ที่ส่งกลับเฉพาะค่าที่เปิดเผยได้ |
| `system_config` | `Anyone can view system config` | `SELECT` | ใช้ `get_public_system_config()` รวม URL โลโก้หน้าเข้าสู่ระบบ |
| `system_config` | `Staff and Admins can update system config` | `UPDATE` | ใช้สิทธิ์ปรับการตั้งค่าของ Admin ที่อนุมัติแล้ว |
