# ซ้อมสำรอง กู้คืน และย้อนแอป Experiment C

ซ้อมวันที่ 3 ธันวาคม 2569 ด้วย Supabase ในเครื่อง 2 โครงการ แยก Docker network, database และ Storage volume ใช้บัญชีและรูปจำลองทั้งหมด ปิด Worker scheduler และไม่ได้ตั้งปลายทางส่งข้อความจริง ผลนี้วัดการกู้จาก logical dump ไปยัง schema ที่สร้างจาก migrations ของ C

## ผลการกู้ในรอบทดสอบแอปย้อนกลับ

| จุดตรวจ | ผล |
| --- | --- |
| ต้นทางและปลายทาง | Supabase CLI 2.122.0, PostgreSQL 17.11, GoTrue 2.197.0, Storage API 1.84.19 ทั้งสองฝั่ง |
| ฐานข้อมูล | ใช้ migrations ฐาน 42 ไฟล์ ลำดับตรงกัน ตรวจจำนวนแถวครบทุกตารางที่อยู่ใน dump รวม 14 ตารางใน `public` และ 2 ตารางใน `auth` จากนั้นใช้ migration เพิ่ม 2 ไฟล์กับปลายทางแล้วตรวจอีกครั้ง |
| ความสัมพันธ์ | UUID ของผู้ยืมและรายการยืมตรงต้นฉบับ การจองที่ส่งมอบแล้วเชื่อมกับรายการยืมสถานะ `approved` และอุปกรณ์สถานะ `borrowed` ประวัติยืมพิเศษยังเป็น `returned` พร้อมผู้สร้างและผู้รับคืน เหตุการณ์ outbox ยังมี delivery รอส่งหนึ่งรายการและ attempts เท่ากับ 0 |
| Auth | บัญชีผู้ยืม Staff และ Admin ทั้ง 3 บัญชีล็อกอินด้วยรหัสผ่านเดิมหลังการกู้ และได้ UUID เดิม ตรวจบทบาทและสถานะโปรไฟล์ด้วย SQL |
| ไฟล์ | หลังรับ dump แต่ก่อนคัดลอกไฟล์ Storage ตอบ HTTP 400 เมื่อขอรูปที่ปลายทาง หลังสร้าง bucket สาธารณะและอัปโหลดผ่าน Storage API แล้วดาวน์โหลดได้ และ SHA-256 ตรงกับต้นทาง |
| แอป | แอป C รุ่นก่อนรอบนี้เปิดหน้า `/my-loans` และ `/equipment/<id>` ด้วยบัญชีจำลอง ข้อมูลในหน้าและลิงก์รูปชี้ปลายทาง ตรวจ server actions ของการยืมด่วน การจองและพร้อมรับ การส่งมอบ การรับคืน และการยืมพิเศษ |
| รุ่นแอปที่ซ้อมย้อน | Next.js 16.4.6 standalone build วันที่ 1 ธ.ค. 2569, BUILD_ID `DZQ07cEDQLDgra9wpWlpb` จาก Experiment C บนฐานซอร์ส Git `83aa4f7` และการเปลี่ยนของ C ในเครื่อง สำเนาทดสอบปรับเฉพาะ URL ของ fixture ที่ฝังใน build และตั้งค่า API ให้ชี้ฐานกู้คืน ไม่ได้แก้พฤติกรรมของแอปรุ่นนั้น |

รูปจำลองอยู่ที่ `equipment-images/equipment/restore-drill.png` SHA-256 `282a5688c9d2770438742a8b1b14bdc58165722d00eb539b7f8418b24f2ebd24` ไฟล์ dump มีขนาด 12,357 ไบต์ SHA-256 `8e0a8c77a126243b7f00a0b8d6b6294efca74faa008ffc53027c16e8bf929ca2`

### เวลาในรอบแรก

| ส่วนที่วัด | เวลา |
| --- | ---: |
| เตรียมบริการของแต่ละโครงการ รวมดึงอิมเมจที่ยังไม่อยู่ในเครื่อง รันพร้อมกัน | 140.7–141.7 วินาที |
| สำรอง DB และคัดลอก archive จาก container | 0.341 วินาที |
| ดาวน์โหลดและตรวจ hash ไฟล์รูปสำหรับสำรอง | 0.094 วินาที |
| กู้ DB รวมคัดลอก archive ล้าง seed ในปลายทาง และ `pg_restore` | 0.371 วินาที |
| สร้าง bucket กู้ไฟล์ ดาวน์โหลดตรวจ hash และเปลี่ยน URL ในแถวอุปกรณ์ | 0.379 วินาที |
| ตั้งแต่เริ่มกู้ DB ถึง SQL, Auth, Storage และ API ผ่าน | 4.277 วินาที |
| ทดสอบหน้าและ server actions บนแอปรุ่นย้อนกลับ หลังเซิร์ฟเวอร์พร้อม | 4.317 วินาที |

เวลาแถวธุรกิจล่าสุดที่ตรวจใน dump คือ **3 ธ.ค. 2569 14:32:45.994997 น.** เวลาไทย ตัว archive ระบุเริ่มสร้าง **14:33:29 น.** เวลาไทย ระหว่างสองจุดนี้ไม่มีการเขียนข้อมูลธุรกิจใน fixture เวลาดังกล่าวใช้บอกความสดของข้อมูลและระยะฟื้นตัวของการซ้อมนี้ ขนาดข้อมูลจริง งานอ่านพร้อมกัน และเวลาจัดเตรียมโครงสร้างพื้นฐานมีผลต่อระยะกู้จริง

### ผลทดสอบแอปย้อนกลับบน migration ฉบับก่อนปรับรอบสุดท้าย

รอบที่ทดสอบแอป C สร้างปลายทางใหม่ด้วยอิมเมจที่อยู่ในเครื่อง ใช้เวลา **40.081 วินาที** ตรวจ SHA-256 ของ archive แล้วกู้จาก archive และไฟล์เดิม ตรวจ SQL, Auth, Storage และ API ผ่านใน **5.103 วินาที** นับจากเริ่มกู้ แล้วเพิ่ม migrations ต่อไปนี้โดยตรวจ SHA-256 ของต้นฉบับกับสำเนาก่อนรัน

| Migration ที่เพิ่ม | SHA-256 |
| --- | --- |
| `20261203072907_guard_equipment_retirement.sql` | `136dda5880046b076aeb0a5e3155c2f02b1f5aef3c437f2b466506f8b2b1f9bf` |
| `20261203073128_enforce_borrower_booking_capacity.sql` | `828d175789ce00192e1f1b47edd53b951d5f1651691785608a8c4ca3c52f81e7` |

เพิ่ม migrations ใน **1.925 วินาที** ปลายทางมี 44 migrations ตรวจชุด SQL/Auth/Storage/API ผ่านซ้ำ ใช้แอป C รุ่นเดิมตรวจหน้าประวัติและรายละเอียด แล้วทำรายการยืมด่วน จองและอนุมัติพร้อมรับ ส่งมอบ รับคืน และสร้างและคืนรายการยืมพิเศษครบใน **3.928 วินาที** หลังแอปพร้อม จับเวลาต่อเนื่องตั้งแต่เริ่มกู้ถึงตรวจ workflow ทั้งหมดผ่านได้ **15.203 วินาที** บนปลายทางที่เตรียมไว้แล้ว รอบนี้ทดสอบการยืมปกติผ่านเจ้าหน้าที่ที่เคาน์เตอร์ ส่วนการสแกนกล้อง QR อยู่นอกการซ้อมย้อนแอปรอบนี้

ชุด A ที่ใช้เป็นฐานเปรียบเทียบเรียก RPC `complete_special_loan` และ `cancel_special_loan` จากไคลเอนต์ SQL ตรวจพบว่า `authenticated` ไม่มี `EXECUTE` ที่ฟังก์ชันทั้งสองในฐานที่กู้และอัปเกรดแล้ว รุ่นย้อนกลับที่ผ่านในรอบนี้คือแอป C build ข้างต้น การทดสอบชุด A จำกัดอยู่ที่การอ่านโค้ดและตรวจสิทธิ์บนฐานจำลอง [ไคลเอนต์ของชุด A ณ commit เดิม](https://github.com/xmasbally-th/notebook-system-v4/blob/83aa4f7/lib/specialLoans.ts#L322), [migration ยืมพิเศษของ C](../supabase/migrations/20261128140132_atomic_special_loan_transitions.sql)

### ผลกู้ฐานซ้ำบน W07, W02 และ W03 ฉบับสุดท้าย

สร้างต้นทางและปลายทางจำลองชุดใหม่จากฐาน 42 migrations เตรียมแต่ละชุดประมาณ **42.2 วินาที** บน PostgreSQL 17.11 สร้างบัญชีและข้อมูลจำลองใหม่แล้วสำรองก่อนโหลด archive เข้าปลายทาง ค่าเวลาและ hash ในตารางก่อนหน้ามาจากการทดสอบแอปย้อนกลับคนละรอบ

| Migration ที่เพิ่มหลังการกู้ | SHA-256 |
| --- | --- |
| `20261203072907_guard_equipment_retirement.sql` | `63dfb8a09dadab464d5e7673ab61f07b6e466fc8f1ab1049883f5032cb50e547` |
| `20261203073128_enforce_borrower_booking_capacity.sql` | `21fa14f9b6729b14f72a28c5d9303ea867c21f7393ca8be087c6569b37a4bad1` |
| `20261203074119_guard_admin_reservation_transitions.sql` | `83c69bfa9374c8361600ed37dffade54fba3a42408c1dd84b7c98ca55e6813a2` |

ตรวจ SHA-256 ของไฟล์ migration ทั้งต้นฉบับและสำเนาที่ใช้รัน ปลายทางมี **45 migrations** หลังอัปเกรด จำนวนแถวใน 14 ตารางของแอปและ 2 ตาราง Auth ตรงกับต้นทางทั้งก่อนและหลังอัปเกรด SQL ตรวจความสัมพันธ์ สถานะ ประวัติยืมพิเศษ และ outbox ผ่าน บัญชีผู้ยืม Staff และ Admin ทั้งสามเข้าสู่ GoTrue ด้วยรหัสและ UUID เดิม หลังเข้าสู่ระบบอ่านประวัติและรายละเอียดอุปกรณ์ผ่าน REST ได้ รูปที่กู้แยกมี SHA-256 เดิมและดาวน์โหลดผ่าน URL ที่อ้างในแถวอุปกรณ์ได้

ไฟล์ dump รอบนี้ขนาด **12,319 ไบต์** SHA-256 `6ac40bd87df8c2adeb075df6760273540e6c5769a0a48d7517501d9fcb5d57a2` แถวธุรกิจล่าสุดคือ **3 ธ.ค. 2569 21:42:12.046908 น.** เวลาไทย กู้ฐานและตรวจชุดฐาน 42 migrations ใน **1.590 วินาที** อัปเกรดและยืนยันจำนวน migrations ใน **1.303 วินาที** ระยะตั้งแต่เริ่มกู้ถึงตรวจ SQL/Auth/Storage/REST ผ่านหลังอัปเกรดคือ **3.495 วินาที** โดยเริ่มจากบริการที่พร้อมแล้ว

ผลรอบนี้ครอบคลุมฐานข้อมูล Auth, Storage และ REST ความเข้ากันได้ของแอป C รุ่นย้อนกลับยืนยันเฉพาะ build และสอง hash ในหัวข้อก่อนหน้า สำเนา build นั้นถูกลบหลังซ้อม รอบนี้ไม่ได้รวม migration รายงาน W10 `20261203074704_admin_report_overview.sql` และยังไม่ยืนยันการย้อนแอปกับชุด 45 migrations นี้

### สิ่งที่ต้องทำให้ครบเมื่อเปลี่ยนปลายทาง

- รูปมีทั้งแถวอ้างอิงและไบต์ใน Storage แอปบันทึก URL สาธารณะแบบเต็มลง `equipment.images` จึงต้องรักษา URL เดิมหรือเปลี่ยน origin ในแถวให้ตรงกับ bucket ที่กู้ ค่า hash ต้องตรงหลังเปลี่ยนลิงก์ด้วย [การอัปโหลดรูป](../lib/uploadImage.ts), [คู่มือสำรองและกู้คืน Supabase](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore)
- หน้ารายละเอียดอุปกรณ์ใช้ `img` และอ้างรูปจาก Storage ตรง ส่วนประวัติการยืมใช้ Next Image เมื่อใช้ URL ปลายทางจำลองที่อยู่นอกรายการ `images.remotePatterns` ตัว optimizer ตอบ **HTTP 400** พร้อมข้อความ `"url" parameter is not allowed` แม้ดาวน์โหลดรูปจาก Storage ได้ URL โครงการ cloud เดิมพร้อม path `/storage/v1/object/public/**` อยู่ในรายการที่อนุญาตตามค่าของแอป ข้อจำกัดที่พบในการซ้อมเกิดกับปลายทางที่เปลี่ยน host ให้เพิ่ม origin และ path ของ Storage ใหม่ใน `remotePatterns` แล้ว build และตรวจรูปในหน้าที่ใช้ Next Image อีกครั้ง [ค่ารูปของ Next](../next.config.js), [หน้ารายละเอียด](../app/equipment/%5Bid%5D/page.tsx), [หน้าประวัติ](../components/loans/MyLoansClient.tsx)
- คำสั่งสำรองก่อนลบในหน้าจัดการข้อมูลบันทึกแถวลง `data_backups` ส่วนการกู้ทั้งระบบต้องใช้ dump/Storage/config ของปลายทางตามขั้นตอนด้านล่าง [คำสั่งจัดการข้อมูล](../app/admin/data-management/actions.ts)
- รอบนี้ทดสอบ email/password เท่านั้น การย้าย OAuth, JWT signing keys, session เดิม, การตั้งค่าบริการ และการส่ง Discord/WeLPRU ต้องตรวจแยกตามค่าของระบบปลายทาง ใช้การกู้ **ข้อมูลของแอปและบัญชีรหัสผ่าน** ลงบน migrations ชุดตรงกัน โดยไม่ได้ทดสอบ managed backup/PITR หรือการกู้ extensions ที่อยู่นอก migrations [สิ่งที่ต้องตั้งค่าเมื่อย้าย Supabase](https://supabase.com/docs/guides/platform/migrating-within-supabase/backup-restore)

## ขั้นตอนกู้ซ้ำ

1. สร้าง Supabase local 2 โครงการด้วย `supabase init --workdir <dir>` กำหนด `project_id` และพอร์ต API/DB/shadow แยกกัน เช่น 57321/57322/57320 กับ 58321/58322/58320 คัดลอก migrations ฐานชุดเดียวกันลงทั้งสองโครงการก่อน `supabase start --workdir <dir>` ใช้เฉพาะข้อมูลจำลอง
2. สร้างบัญชี `restore-borrower@example.test`, `restore-staff@example.test` และ `restore-admin@example.test` ผ่าน GoTrue Admin API ของต้นทาง ใช้รหัสผ่านสุ่มครั้งเดียวและเก็บในไฟล์ fixture ชั่วคราว ตั้งโปรไฟล์ทั้งสามเป็น `approved` และบทบาทตามชื่อ ตั้งชื่อ นามสกุล คำนำหน้า เบอร์จำลอง ประเภทบุคคล รหัสผู้ใช้ และแผนกให้ครบ
3. สร้าง bucket สาธารณะ `equipment-images` และอัปโหลด PNG จำลองที่ path `equipment/restore-drill.png` สร้างอุปกรณ์ `RESTORE-IMAGE-1` และเก็บ URL เต็มเป็น JSON array ใน `equipment.images` ใช้ UUID คงที่ตาม [ตัวตรวจ SQL](../scripts/db-tests/restore_integrity.sql) สร้างคิว `ready` ของผู้ยืมแล้วเรียก `pickup_reservation_atomic(id, staff_id, 'staff')` ให้เกิดรายการยืมและ outbox สร้างประวัติยืมพิเศษ `returned` ของผู้ยืมโดย Admin ตรวจ fixture ด้วย SQL ก่อนสำรองและบันทึก loan ID ต้นทาง
4. สำรองข้อมูลแอปและบัญชีด้วย `pg_dump` ในฐานต้นทาง จากนั้นคัด archive ออกมา ดาวน์โหลดรูปแยกผ่าน Storage API เก็บ SHA-256 ของทั้งสองไฟล์พร้อมรายการ bucket/path, migration versions, รุ่นฐานและเวลาแถวล่าสุด ตัวอย่างใช้ชื่อไฟล์ใน container

   ~~~sh
   pg_dump -U postgres -d postgres --format=custom --data-only \
     --table='public.*' --table=auth.users --table=auth.identities \
     --file=/tmp/notebook-restore.dump
   ~~~

5. ยืนยันปลายทางเป็นฐานจำลองที่เพิ่งสร้าง มี migration versions ตรงกับต้นทางและ `auth.users` ยังว่าง คัด archive เข้าปลายทาง ล้างเฉพาะ seed ของตาราง `public` ในปลายทางจำลอง แล้วกู้ด้วยคำสั่งด้านล่าง ผู้ใช้ `postgres` ของอิมเมจนี้หยุด trigger ของ `auth.users` ไม่ได้ จึงใช้ `supabase_admin` ของ container local เท่านั้น เพื่อไม่ให้ trigger สร้างโปรไฟล์หรือแจ้งเตือนซ้ำขณะโหลดข้อมูล ตรวจ exit code ก่อนทำขั้นต่อไป

   ~~~sh
   pg_restore -U supabase_admin -d postgres --data-only --disable-triggers \
     --single-transaction --exit-on-error /tmp/notebook-restore.dump
   ~~~

6. สร้าง bucket และอัปโหลดรูปเข้า Storage ของปลายทาง เปรียบเทียบ hash จาก URL ที่ดาวน์โหลดจริง หาก origin เปลี่ยน ให้แก้ URL ใน `equipment.images` โดยรักษา bucket และ key ตรวจจำนวนแถวของตารางที่สำรอง เทียบ UUID ของ loan ID ต้นทาง และรัน `psql -X -v ON_ERROR_STOP=1 -f scripts/db-tests/restore_integrity.sql` กับปลายทาง
7. ล็อกอินทั้งสามบัญชีผ่าน GoTrue ของปลายทาง เปิดประวัติและรายละเอียดเครื่องด้วยแอป ตรวจทั้ง URL รูปตรงและ `/_next/image` เมื่อมีการใช้ optimizer คงการส่งภายนอกไว้ในสถานะปิดระหว่างตรวจ outbox
8. ใช้สำเนาแอป C รุ่นที่ระบุและตั้งค่าให้ชี้ปลายทางที่กู้มา ทดสอบยืม จอง ส่งมอบ รับคืน และยืมพิเศษหลัง migration ที่ต้องรองรับ เทียบสถานะฐานหลังแต่ละคำสั่ง เมื่อกู้รอบใหม่ให้เก็บต้นทางและ archive ไว้ แล้วสร้างปลายทางจำลองว่างเพื่อไม่ให้ seed หรือไฟล์จากรอบก่อนปะปน
9. เมื่อจบ ให้หยุดแอปทดสอบและใช้ `supabase stop --project-id <id>` เฉพาะสองโครงการจำลอง หากใช้ `--no-backup` ให้ตรวจ ID ก่อนเพราะจะลบ volumes ของโครงการนั้น จากนั้นตรวจ containers, networks, volumes และ process ที่ใช้พอร์ตทดสอบ ลบสำเนา build, dump, รูปและรหัสผ่านชั่วคราวจากพื้นที่ซ้อม

หลังแต่ละรอบตรวจแล้วว่า container, network, volume และไฟล์ชั่วคราวของโครงการซ้อมถูกลบ พอร์ตทดสอบว่าง และการหยุดบริการจำกัดเฉพาะโครงการซ้อม

<details>
<summary>รายชื่อ migrations ฐาน 42 ไฟล์ตามลำดับ</summary>

~~~text
00001_v5_base_schema.sql
00002_v5_security_and_triggers.sql
00003_v5_system_seed.sql
00004_v5_security_hardening.sql
00005_v6_time_slot_conflict_fix.sql
20260225100000_fix_constraints_and_rls.sql
20260225100001_fix_notification_trigger.sql
20260225100002_fix_special_loan_equipment_status.sql
20260228100003_add_approved_by_to_loan_requests.sql
20260228100004_add_loan_requests_index.sql
20260302100005_add_auto_archive_policy.sql
20260320100006_add_welpru_user_id.sql
20260326100007_sync_special_loans_equipment_status.sql
20260512100008_equipment_sync_triggers.sql
20260512100009_notification_settings.sql
20260512100010_welpru_api_key.sql
20260520100011_equipment_admin_and_status.sql
20260520100012_remove_support_chat.sql
20260521100013_add_booking_triggers_and_profile_guard.sql
20260525100014_align_and_harden_system_config.sql
20260525100015_fix_notifications_delete_policy.sql
20260525100016_harden_evaluations_and_config.sql
20260609100017_atomic_special_loan_ops.sql
20260609100018_fix_return_equipment_sync.sql
20260609100019_enforce_approved_users.sql
20260609100020_sync_special_loans_trigger.sql
20260609100022_universal_notifications.sql
20260609100023_fix_profile_trigger.sql
20260611100000_add_loan_fields_and_relations.sql
20260625100029_add_reject_reason_to_profiles.sql
20260625100030_fix_profile_trigger_service_role.sql
20260625100031_create_staff_activity_view.sql
20261127091227_atomic_pickup_and_return.sql
20261128120000_protect_profile_authorization.sql
20261128140107_regular_notification_outbox.sql
20261128140132_atomic_special_loan_transitions.sql
20261129001552_expose_borrower_booking_configuration.sql
20261130073212_restrict_notification_archive.sql
20261130074013_persist_borrower_booking_switches.sql
20261201012329_create_counter_loan_atomically.sql
20261201094208_staff_dashboard_counts.sql
20261201094516_cache_staff_booking_role_per_statement.sql
~~~

</details>
