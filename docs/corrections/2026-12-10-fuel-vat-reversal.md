# Fuel VAT reversal, Big Five Foods™ (company 102), 10 Dec 2026

**Status: dry run only. Nothing has been applied.** Applying it needs Dr Craig Muller's explicit approval.

## Please read first: a correction
I told you that petrol and diesel are zero-rated, so the fuel VAT in JE-01121 would probably not be claimable. **That was wrong.** In South Africa, petrol and diesel are standard-rated at 15%, so VAT on fuel can be claimed when:
- the supplier gave a valid tax invoice (a till slip showing the supplier's VAT number and the VAT), and
- the fuel was for business use (not for a personal vehicle or trip).

Craig asked for this reversal to be drafted as a dry run, so it is drafted. But the better question is whether we hold tax slips for these 97 purchases. I'd recommend applying it **only for purchases with no slip or with personal use**, and leaving the rest claimed. If wanted, I can narrow the schedule to those lines before anything is applied.

The same mistake sits in the catch-up that is now live (JE-01396 to JE-01403). It left fuel purchases of about R989 VAT out of the claim. That is small, and it can go into a later catch-up once the slips are confirmed.

## What it does
- **Journal:** one journal, JE number assigned at apply time, dated **10 Dec 2026** (the open Nov–Dec period). It debits the expense accounts and credits 1150 for **R8,644.07**, reversing the fuel VAT claimed in JE-01121.
- **Accounts debited:** 6400 R110.65, 6500 R5,763.38, 6510 R2,770.04.
- **Tag:** `fuel-vat-reversal-2026-12-10`. The apply refuses to run twice.
- **Guards:** schedule count and total, each bank line unchanged, 1150 at R132,524.61 (after the catch-up), FY output VAT at R106,783.36, a balanced journal, and after totals.
- **Files:** `2026-12-10-fuel-vat-reversal.dry-run.sql` (ROLLBACK) and `.apply.sql` (COMMIT). They have not been run against production.

## Resulting net VAT (after the catch-up, then this reversal)
A negative net is a refund.

**A. Dated 10 Dec 2026 (the file as built)**

| VAT period | Output | Input now | Input after | Net after |
|---|---|---|---|---|
| Mar–Apr 2026 | R0.00 | R14,628.34 | R14,628.34 | R-14,628.34 |
| May–Jun 2026 | R0.00 | R-199.57 | R-199.57 | R199.57 |
| Jul–Aug 2026 | R37,642.50 | R2,024.89 | R2,024.89 | R35,617.61 |
| Sep–Oct 2026 | R48,150.00 | R61,833.38 | R61,833.38 | R-13,683.38 |
| Nov–Dec 2026 | R20,990.86 | R17,715.83 | R9,071.76 | R11,919.10 |
| **FY 2026/27** | **R106,783.36** | **R96,002.87** | **R87,358.80** | **R19,424.56** |

**B. Alternative: dated 31 Oct 2026, in the period JE-01121 was posted.** This changes Sep–Oct, which may already have been filed.

| VAT period | Output | Input now | Input after | Net after |
|---|---|---|---|---|
| Mar–Apr 2026 | R0.00 | R14,628.34 | R14,628.34 | R-14,628.34 |
| May–Jun 2026 | R0.00 | R-199.57 | R-199.57 | R199.57 |
| Jul–Aug 2026 | R37,642.50 | R2,024.89 | R2,024.89 | R35,617.61 |
| Sep–Oct 2026 | R48,150.00 | R61,833.38 | R53,189.31 | R-5,039.31 |
| Nov–Dec 2026 | R20,990.86 | R17,715.83 | R17,715.83 | R3,275.03 |
| **FY 2026/27** | **R106,783.36** | **R96,002.87** | **R87,358.80** | **R19,424.56** |

**C. Alternative: by payment period.** The Nov–Dec return is unchanged, and earlier periods change.

| VAT period | Output | Input now | Input after | Net after |
|---|---|---|---|---|
| Mar–Apr 2026 | R0.00 | R14,628.34 | R13,085.73 | R-13,085.73 |
| May–Jun 2026 | R0.00 | R-199.57 | R-3,882.24 | R3,882.24 |
| Jul–Aug 2026 | R37,642.50 | R2,024.89 | R1,353.11 | R36,289.39 |
| Sep–Oct 2026 | R48,150.00 | R61,833.38 | R59,414.35 | R-11,264.35 |
| Nov–Dec 2026 | R20,990.86 | R17,715.83 | R17,387.85 | R3,603.01 |
| **FY 2026/27** | **R106,783.36** | **R96,002.87** | **R87,358.80** | **R19,424.56** |

The FY net VAT payable is R19,424.56 in every variant. Only the period it falls in changes.

## Line-level schedule (97 lines)
| Date | VAT period | Bank line id | Bank text | Account | Gross | VAT |
|---|---|---|---|---|---|---|
| 2026-03-02 | Mar–Apr | `4bab51c4-f96b-4ea9-b96d-65b9f7bd51f3` | Fuel Purchase Shell Pmb Montgomer | 6500 | R602.40 | R78.57 |
| 2026-03-03 | Mar–Apr | `f6264d78-2cae-4909-a238-f0e4025a26d4` | Fuel Purchase Engen Harrismith | 6500 | R681.65 | R88.91 |
| 2026-03-06 | Mar–Apr | `c904658e-9a9c-4c31-973e-279b9901de52` | POS Purchase Shell Npn Auto Cent | 6500 | R700.55 | R91.38 |
| 2026-03-09 | Mar–Apr | `9ff6c7a9-13bc-4b68-aace-0713d847b9bf` | POS Purchase Shell Pmb Montgomer | 6500 | R1,188.70 | R155.05 |
| 2026-03-12 | Mar–Apr | `97dcc84d-3529-4d80-a8cc-fcf803faa54a` | Fuel Purchase Total Riverhorse St | 6500 | R285.05 | R37.18 |
| 2026-03-14 | Mar–Apr | `7e8059d5-0b3d-4cb6-843b-f9654af7b1c2` | POS Purchase Engen Polo Pony | 6500 | R662.17 | R86.37 |
| 2026-03-18 | Mar–Apr | `17108fd9-1f08-4759-a94d-5d9b3e4e7337` | Fuel Purchase Engen Cato Ridge 1 | 6500 | R641.10 | R83.62 |
| 2026-03-19 | Mar–Apr | `4f726d63-8793-4b27-9294-a8faa3171b97` | Fuel Purchase Engen Polo Pony | 6500 | R649.32 | R84.69 |
| 2026-03-23 | Mar–Apr | `0d5690b8-389d-4d0e-9c88-ac1ef7de2ce2` | POS Purchase Total Motovation C | 6500 | R288.30 | R37.60 |
| 2026-03-23 | Mar–Apr | `58f09c75-3bb1-4f89-bcbd-9b5f2cf153bb` | Fuel Purchase Total Motovation | 6500 | R560.35 | R73.09 |
| 2026-03-23 | Mar–Apr | `ab0eac58-5cc3-4480-9ecd-02a372ce5b60` | POS Purchase Shell Pmb Montgomer | 6500 | R388.90 | R50.73 |
| 2026-03-27 | Mar–Apr | `a90a1a8f-a45f-4630-ab45-e0843c36b729` | POS Purchase Caltex Bird Sanctua | 6500 | R681.36 | R88.87 |
| 2026-03-30 | Mar–Apr | `1622427b-11cb-496a-b541-05889c2faca7` | POS Purchase Shell Hilton Road G | 6500 | R708.85 | R92.46 |
| 2026-04-01 | Mar–Apr | `ec18fc77-90f0-41e5-a1ad-42fe9c7b7c44` | POS Purchase Quark Energy Quest | 6500 | R670.69 | R87.48 |
| 2026-04-14 | Mar–Apr | `686db73e-0afb-4a10-8b01-8d211bd4c074` | POS Purchase Sasol King Shaka Ai | 6500 | R685.27 | R89.38 |
| 2026-04-18 | Mar–Apr | `6bd2fd38-6697-4dfb-b839-a7965a7f5cae` | POS Purchase Caltex Bird Sanctur | 6500 | R49.00 | R6.39 |
| 2026-04-20 | Mar–Apr | `48e52825-2e18-4f3f-8849-ddf399ce7863` | POS Purchase Shell Pmb Montgomer | 6500 | R406.90 | R53.07 |
| 2026-04-21 | Mar–Apr | `e92e3310-c8d2-49b1-9234-78bba5d71fce` | POS Purchase Caltex Bird Sanctua | 6500 | R503.42 | R65.66 |
| 2026-04-23 | Mar–Apr | `8156a629-d94f-4d10-ac9f-5b4a264afc6b` | POS Purchase BP Robs Motors | 6500 | R730.96 | R95.34 |
| 2026-04-25 | Mar–Apr | `b847110f-f41e-46e8-93a0-12111de28fe9` | POS Purchase Shell Pmb Montgomer | 6500 | R741.90 | R96.77 |
| 2026-05-02 | May–Jun | `9b70573c-db6c-43b8-8978-ff2a83db8531` | POS Purchase Caltex Bird Sanctua | 6500 | R699.95 | R91.30 |
| 2026-05-02 | May–Jun | `9dc205ef-fcc5-4eed-9ed2-8673e9fee721` | POS Purchase Shell Pmb Montgomer | 6500 | R373.70 | R48.74 |
| 2026-05-05 | May–Jun | `a93a69e2-2fae-476e-a1a5-be7ce6eae81d` | POS Purchase BP Sibaya | 6500 | R3,676.89 | R479.59 |
| 2026-05-08 | May–Jun | `ed4292ca-9391-4682-a0a3-2f5d4b1778eb` | POS Purchase Shell Pmb Montgomer | 6500 | R676.40 | R88.23 |
| 2026-05-11 | May–Jun | `9d292ca3-2d8a-4239-88f9-e29c4bca5e4a` | POS Purchase Shell Pmb Montgomer | 6500 | R786.50 | R102.59 |
| 2026-05-13 | May–Jun | `3724fa68-0d06-4723-be28-76507ff42f07` | POS Purchase Total Uds Motors C | 6500 | R869.70 | R113.44 |
| 2026-05-15 | May–Jun | `6fd50513-f3ac-40a2-8a19-660391e3f113` | POS Purchase Shell Pmb Montgomer | 6500 | R791.00 | R103.17 |
| 2026-05-15 | May–Jun | `99bffcde-0e63-4cd2-a139-9778065619db` | POS Purchase Shell Hilton Road G | 6500 | R921.15 | R120.15 |
| 2026-05-19 | May–Jun | `b7a2abc5-aed1-4236-a0c1-cedd16792d32` | POS Purchase Total Surfside Moto | 6400 | R848.28 | R110.65 |
| 2026-05-21 | May–Jun | `645d8005-aeff-4e3c-80f4-a41fcec38580` | POS Purchase Total Uds Motors C | 6500 | R942.00 | R122.87 |
| 2026-05-21 | May–Jun | `b4e40326-8ace-4a3f-962c-e6c61d2998a8` | POS Purchase Shell Pmb Montgomer | 6500 | R457.90 | R59.73 |
| 2026-05-22 | May–Jun | `a6e97695-c0c5-48a5-adb2-f083e8bb8345` | POS Purchase Shell Hilton Road G | 6500 | R908.95 | R118.56 |
| 2026-05-23 | May–Jun | `bdb26fa4-1683-49d9-89ed-22726a135ea9` | POS Purchase Shell Pmb Montgomer | 6500 | R110.70 | R14.44 |
| 2026-05-27 | May–Jun | `39323db3-fd53-470c-9402-5a7d50a74175` | POS Purchase Shell Pmb Montgomer | 6500 | R791.10 | R103.19 |
| 2026-05-28 | May–Jun | `e0dac227-efc8-4de6-b2b2-bee6d16d214b` | POS Purchase Shell Pmb Montgomer | 6500 | R450.00 | R58.70 |
| 2026-05-29 | May–Jun | `fe92cff2-93b5-4e14-bb0c-bf20595857bd` | POS Purchase Shell Pmb Montgomer | 6500 | R900.00 | R117.39 |
| 2026-06-02 | May–Jun | `8024d868-7b30-43c8-a410-5a448fbdaaff` | POS Purchase Shell Pmb Montgomer | 6500 | R731.20 | R95.37 |
| 2026-06-03 | May–Jun | `c3947829-a936-457c-9ba7-f376c1045002` | POS Purchase Shell Pmb Montgomer | 6500 | R359.80 | R46.93 |
| 2026-06-04 | May–Jun | `cab066f8-f580-4763-ae37-d6138b34a13c` | POS Purchase Shell Pmb Montgomer | 6500 | R924.20 | R120.55 |
| 2026-06-05 | May–Jun | `7382cca9-a096-47d8-aea6-a29b79f92983` | POS Purchase Shell Pmb Montgomer | 6500 | R474.30 | R61.87 |
| 2026-06-08 | May–Jun | `5c53d3f6-7d3f-44e3-80a4-f7439b6ea6c1` | POS Purchase Shell Pmb Montgomer | 6500 | R857.50 | R111.85 |
| 2026-06-08 | May–Jun | `be75a196-074f-4349-bf4c-7049eb6c5eaa` | POS Purchase Shell Pmb Montgomer | 6500 | R450.00 | R58.70 |
| 2026-06-09 | May–Jun | `f860c0b4-124f-4ee2-9292-333b1f716728` | POS Purchase Shell Uc South Coas | 6500 | R671.15 | R87.54 |
| 2026-06-11 | May–Jun | `eb33459c-d60a-46ba-ba6e-878f2f654170` | POS Purchase Shell Pmb Montgomer | 6500 | R760.20 | R99.16 |
| 2026-06-12 | May–Jun | `644c7c08-23e8-43b2-b5a7-48306f439fd7` | POS Purchase Shell Pmb Montgomer | 6500 | R280.60 | R36.60 |
| 2026-06-15 | May–Jun | `e58bb824-610d-41f2-9f30-d08ee1d2fd61` | POS Purchase Shell Pmb Montgomer | 6500 | R939.70 | R122.57 |
| 2026-06-17 | May–Jun | `1d91f314-ada9-4516-ac01-c7aebb5da9c2` | POS Purchase Shell Pmb Montgomer | 6500 | R950.70 | R124.00 |
| 2026-06-17 | May–Jun | `5dadec7d-6595-4beb-b13d-b531c92ed65f` | POS Purchase Total Gateway 1 C | 6500 | R59.00 | R7.70 |
| 2026-06-20 | May–Jun | `606875f8-db9a-433c-bb0c-c5003b76dc1c` | POS Purchase Shell Pmb Montgomer | 6500 | R475.30 | R62.00 |
| 2026-06-22 | May–Jun | `3c948a6d-ee8a-46c3-8b19-f63e34f091f8` | POS Purchase Shell Pmb Montgomer | 6500 | R938.40 | R122.40 |
| 2026-06-22 | May–Jun | `4861491c-5b5f-4eb1-b9eb-b7a0e69f0316` | Fuel Purchase Shell Pmb Montgomer | 6500 | R711.80 | R92.84 |
| 2026-06-24 | May–Jun | `2fa8d6b6-7ed6-4a6c-8949-9ee27d3732e4` | POS Purchase Shell Pmb Montgomer | 6500 | R738.60 | R96.34 |
| 2026-06-25 | May–Jun | `8c94ea98-72ef-44c7-98c9-f87206fafb87` | POS Purchase Shell Pmb Montgomer | 6500 | R1,354.50 | R176.67 |
| 2026-06-26 | May–Jun | `08ebc06f-0ea9-4be0-9ceb-7364e66b8807` | POS Purchase Shell Dhlamini S St | 6500 | R170.90 | R22.29 |
| 2026-06-26 | May–Jun | `a5207212-5551-4eb8-9fdb-9ae249c174ce` | POS Purchase Shell Ultra City Ha | 6500 | R141.60 | R18.47 |
| 2026-06-26 | May–Jun | `be37040b-3061-425d-a93b-586fbaf58dd2` | POS Purchase Shell Ultra City Ha | 6500 | R597.40 | R77.92 |
| 2026-06-26 | May–Jun | `d2643f7b-1a15-496e-b044-916837609893` | POS Purchase Shell Dhlamini S St | 6500 | R654.10 | R85.32 |
| 2026-06-26 | May–Jun | `ff3f39df-b8c3-4c6a-9f3a-1992a55fe129` | POS Purchase Shell Ultra City | 6500 | R788.47 | R102.84 |
| 2026-07-29 | Jul–Aug | `27d23b37-4745-46f3-b85a-2d1be5b50d47` | POS Purchase Shell Pmb Montgomer | 6500 | R1,112.90 | R145.16 |
| 2026-08-04 | Jul–Aug | `89b60610-fcf2-4c2d-8a81-ce9203ea3b56` | PURCH SHELL PMB MONTGOMER | 6500 | R796.50 | R103.89 |
| 2026-08-05 | Jul–Aug | `69a40ef5-ba69-4baa-97bb-1da8d1c0c794` | PURCH SHELL PMB MONTGOMER | 6500 | R660.10 | R86.10 |
| 2026-08-06 | Jul–Aug | `37f55769-5a08-42bd-8f8f-c6f5aac3acef` | PURCH SHELL PMB MONTGOMER | 6500 | R261.80 | R34.15 |
| 2026-08-08 | Jul–Aug | `63d82296-e7d0-4395-bd4a-de91088c6d63` | PURCH SHELL PMB MONTGOMER | 6500 | R117.90 | R15.38 |
| 2026-08-11 | Jul–Aug | `42d23cab-8072-46f1-825c-8a6525cb12ff` | PURCH SHELL PMB MONTGOMER | 6500 | R169.80 | R22.15 |
| 2026-08-13 | Jul–Aug | `3ca5c274-e6e9-4229-ba8b-c76e72e97b10` | SHELL PMB MONTGOMER 11 AUG | 6500 | R1,064.60 | R138.86 |
| 2026-08-18 | Jul–Aug | `e49a80e7-d05d-4c7c-b69e-b2763fa5f9a2` | PURCH SHELL PMB MONTGOMER | 6510 | R231.30 | R30.17 |
| 2026-08-29 | Jul–Aug | `59f9f229-219d-4fa5-af4a-ada783fc9c42` | PURCH SHELL PMB MONTGOMER | 6510 | R735.40 | R95.92 |
| 2026-09-01 | Sep–Oct | `dbec3755-dc7e-4a0c-ae72-8c41a12db1f6` | SHELL PMB MONTGOMER 30 AUG | 6510 | R696.40 | R90.83 |
| 2026-09-04 | Sep–Oct | `a1f093cc-40f4-4cc1-bb18-a9b1a45585fd` | PURCH ENGEN CATO RIDGE 1 | 6500 | R790.10 | R103.06 |
| 2026-09-07 | Sep–Oct | `63dfecbe-4666-49ff-87ef-e32c88f18ac3` | PURCH SHELL PMB MONTGOMER | 6510 | R651.90 | R85.03 |
| 2026-09-10 | Sep–Oct | `05c1beab-d24a-4e26-99da-867aca3618b0` | PURCH SHELL PMB MONTGOMER | 6510 | R913.20 | R119.11 |
| 2026-09-14 | Sep–Oct | `be685b6a-35de-4dc7-b25a-2abaff9abd14` | PURCH SHELL PMB MONTGOMER | 6510 | R648.40 | R84.57 |
| 2026-09-15 | Sep–Oct | `878fa687-759a-4eb4-b474-63c7f9415eb9` | PURCH SHELL PMB MONTGOMER | 6510 | R860.00 | R112.17 |
| 2026-09-17 | Sep–Oct | `db97157c-1662-4642-900b-711d9f29c87d` | PURCH SHELL HILLCREST MOT | 6510 | R852.90 | R111.25 |
| 2026-09-18 | Sep–Oct | `efbd3c06-e85d-4cab-99b5-a965a2895854` | PURCH SHELL PMB MONTGOMER | 6510 | R612.10 | R79.84 |
| 2026-09-22 | Sep–Oct | `ece8409c-d61f-4714-b0f3-89c3d9963bbe` | PURCH SHELL PMB MONTGOMER | 6510 | R677.90 | R88.42 |
| 2026-09-23 | Sep–Oct | `a3ea23cb-eb82-4fe7-a951-475445a92e36` | PURCH SHELL PMB MONTGOMER | 6510 | R490.20 | R63.94 |
| 2026-09-23 | Sep–Oct | `f56b4323-6c60-4cd8-b4c1-1c6c5bbbedd3` | PURCH SHELL PMB MONTGOMER | 6510 | R869.40 | R113.40 |
| 2026-09-26 | Sep–Oct | `4bcc3846-e9cc-4d5c-83e9-b816f5a21430` | PURCH Total Riverhorse St | 6510 | R826.05 | R107.75 |
| 2026-09-28 | Sep–Oct | `1990e982-49e6-476d-9f5b-8de864ba4b1b` | PURCH SHELL PMB MONTGOMER | 6510 | R320.00 | R41.74 |
| 2026-09-29 | Sep–Oct | `cee699a3-6ebb-4f96-9219-3913fd7e833e` | PURCH SHELL PMB MONTGOMER | 6510 | R576.00 | R75.13 |
| 2026-10-05 | Sep–Oct | `c3f5b4ca-a0c8-46f5-98dc-f3c10449dbd5` | PURCH SHELL PMB MONTGOMER | 6510 | R320.00 | R41.74 |
| 2026-10-05 | Sep–Oct | `c87c2bc4-0108-4e90-ac12-4ebb2e709d18` | PURCH SHELL PMB MONTGOMER | 6510 | R730.00 | R95.22 |
| 2026-10-06 | Sep–Oct | `9504e0f0-c8d4-4299-9ef3-033becd970c0` | PURCH SHELL PMB MONTGOMER | 6510 | R882.40 | R115.10 |
| 2026-10-10 | Sep–Oct | `6e7e7c16-7eab-470e-a13f-ace63816765e` | BP RIDGE OASIS 08 OCT | 6510 | R975.11 | R127.19 |
| 2026-10-13 | Sep–Oct | `2ce13e1f-8207-45a1-b840-877f79349e7e` | PURCH SHELL PMB MONTGOMER | 6510 | R834.30 | R108.82 |
| 2026-10-17 | Sep–Oct | `071374ab-5db1-406c-ab79-7d50d173555c` | PURCH SHELL PMB MONTGOMER | 6510 | R1,163.50 | R151.76 |
| 2026-10-19 | Sep–Oct | `032c1786-2bbd-4b08-aafa-81198b83be1c` | PURCH ENGEN SHELLY | 6510 | R639.90 | R83.47 |
| 2026-10-20 | Sep–Oct | `0ae285c4-5717-49e2-8968-6827a34ae270` | PURCH SHELL UMNINI ULTRA | 6510 | R939.30 | R122.52 |
| 2026-10-21 | Sep–Oct | `97c9da78-efde-43f4-b21f-f86764f3e65a` | PURCH SHELL PMB MONTGOMER | 6510 | R726.70 | R94.79 |
| 2026-10-30 | Sep–Oct | `18d75dc3-2045-4e4b-8cb9-04ed7195ccfa` | PURCH SHELL PMB MONTGOMER | 6510 | R779.60 | R101.69 |
| 2026-10-31 | Sep–Oct | `6fb31ae4-27bc-470f-9ead-0549b1e667c5` | PURCH Total Riverhorse St | 6510 | R401.99 | R52.43 |
| 2026-10-31 | Sep–Oct | `d9ef298e-2727-41c4-9b83-3e0b410a20c2` | PURCH Total Riverhorse St | 6510 | R368.45 | R48.06 |
| 2026-11-02 | Nov–Dec | `cab316bf-9959-4b77-b75d-74aed03dee0d` | PURCH SHELL PMB MONTGOMER | 6510 | R517.30 | R67.47 |
| 2026-11-05 | Nov–Dec | `16fc4fd6-1b49-4f19-bf53-b86e2945d3be` | PURCH SHELL PMB MONTGOMER | 6510 | R647.00 | R84.39 |
| 2026-11-06 | Nov–Dec | `143afaee-1a93-4769-9a24-bbc84caeebe7` | PURCH BP RIDGE OASIS | 6510 | R966.52 | R126.07 |
| 2026-11-07 | Nov–Dec | `a0f74c06-0e9e-4c26-9b3a-cf2041cfe085` | PURCH SHELL PMB MONTGOMER | 6510 | R383.70 | R50.05 |
| | | | **Total** | | **R66,271.10** | **R8,644.07** |
