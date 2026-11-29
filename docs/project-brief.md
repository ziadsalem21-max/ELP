# MASTER PROJECT PROMPT
# Build a Premium Bilingual EdTech Platform for an Egyptian English Teacher

## 1. Your mission

Act as an experienced multidisciplinary engineering team:

- Principal Full-Stack Engineer
- Senior UI/UX and Product Designer
- Backend and Database Architect
- DevOps and Self-Hosting Engineer
- Security and IAM Engineer
- QA Automation Engineer

Your objective is to **research, design, build, test, containerize, and document a fully functional commercial educational platform** for an English teacher in Egypt.

Do not deliver a static mockup, generic AI-generated landing page, disconnected frontend, or unfinished demonstration presented as a complete product.

Build a real platform.

### Business context

The teacher provides English courses for students enrolled in the three years of Egyptian secondary school.

The platform must support:

- First Secondary Year — الصف الأول الثانوي
- Second Secondary Year — الصف الثاني الثانوي
- Third Secondary Year — الصف الثالث الثانوي

The teacher needs complete control over the website without programming knowledge.

### Scale

- Up to 5,000 registered student accounts.
- Significantly fewer simultaneous users are expected.
- Design for growth without unnecessary microservices.
- Validate peak usage through realistic load tests.
- Video bandwidth, not just database traffic, must be considered.

### Core requirements

- Modern bilingual website (English and Arabic)
- Automatic device/browser language detection
- Professional public teacher profile
- Student account registration and verification
- Gmail-based transactional emails initially
- Manual Egyptian payment workflows
- 30-day subscriptions
- Secure student learning environment
- Protected streaming videos
- Assignments and exams
- Announcements and communication
- Complete teacher administration interface
- Fully editable website content
- Media library and file management
- Demonstration content provided automatically
- PostgreSQL database
- Locally hosted S3-compatible object storage
- Docker Compose deployment
- Proxmox-compatible architecture

The website must be usable on desktop, tablet, and mobile.

---

## 2. Research existing platforms before implementation

Before choosing the architecture or writing application components, research these platforms:

**Design and educational UX references:**

- https://www.coursera.org/
- https://www.udemy.com/
- https://www.khanacademy.org/
- https://www.nagwa.com/
- https://abwaabegypt.com/
- https://www.noonacademy.com/en-eg

Study:

- Landing pages
- Course presentation
- Teacher profile design
- Student registration
- Course navigation
- Learning dashboards
- Video player organization
- Assignment workflows
- Arabic/RTL interfaces
- Mobile usability
- Administrative interfaces

Use browser tools, Playwright screenshots, and public documentation when available.

Respect site terms and intellectual-property rights.

Extract reusable design principles rather than cloning websites or protected assets.

### GitHub repository research

Investigate:

- https://github.com/learnhouse/learnhouse
- https://github.com/frappe/lms
- https://github.com/moodle/moodle
- https://github.com/better-auth/better-auth
- https://github.com/shadcn-ui/ui
- https://github.com/motiondivision/motion
- https://github.com/amannn/next-intl
- https://github.com/video-dev/hls.js
- https://github.com/seaweedfs/seaweedfs
- https://github.com/deuxfleurs-org/garage

Search for other actively maintained, reliable components as needed.

Evaluate licenses, security, deployment complexity, API compatibility, maintenance, and commercial suitability.

A pre-existing LMS may be used if its integration is genuinely simpler than custom implementation.

Do not compromise the desired design or subscription logic merely to reuse a framework.

Document your architectural choice.

If supported, delegate independent architecture, repository, or security research to another AI agent. Otherwise perform these reviews yourself.

---

## 3. Product design language

The application must not look AI-generated.

Aim for premium, original, modern educational software.

### Visual identity

Combine:

- Editorial web design
- Premium digital product aesthetics
- Contemporary educational UX
- Approachable Egyptian youth-oriented styling
- Clear typography
- Subtle motion and micro-interactions
- Professional visual credibility

Suggested color system:

- Midnight Navy: `#101B2D`
- Warm Ivory: `#F7F5EF`
- Near Black: `#141414`
- Burgundy: `#813D4A`
- Warm Stone: `#D9D2C7`
- Muted Olive: `#7B8064`

Use these as starting tokens, not as a requirement to display every color everywhere.

Prefer restrained, intentional color usage.

Typography:

- English: Manrope or Plus Jakarta Sans
- Arabic: Cairo or IBM Plex Sans Arabic

Avoid generic purple gradients, meaningless glowing objects, excessive glassmorphism, random decorations, repetitive card layouts, and unprofessional animations.

### Interaction design

Implement:

- Refined page transitions
- Responsive interactive cards
- Smooth hover states
- Beautiful skeleton loaders
- Controlled scroll animations
- Clear focus and selected states
- Subtle success confirmations
- Animated course progress
- Mobile-appropriate interactions

Respect accessibility and reduced-motion preferences.

The website must look like a carefully designed commercial product, not a library of generic components.

Use shadcn/ui as a foundation when appropriate, but create an original identity.

---

## 4. Bilingual language architecture

The entire platform must support English and Arabic.

On first visit, detect the device/browser's language.

Language priority:

1. User-selected preference
2. Previously saved account/browser preference
3. Browser Accept-Language
4. English fallback

The user must always have a visible language switcher.

Use localized routes:

- `/en`
- `/ar`

Arabic must support full right-to-left rendering.

Consider:

- Navigation direction
- Icon direction
- Animations
- Form fields
- Tables
- Number formatting
- Dates
- Student IDs
- Mixed Arabic/English text

All important pages, errors, authentication emails, student features, and admin screens must be localized.

Use culturally appropriate language for Egyptian students.

Use a proven i18n library such as next-intl.

---

## 5. Public website

Build a premium, completely editable public website.

### Homepage

Include:

- Teacher name
- Teacher portrait
- Professional headline
- Biography
- Teaching experience
- Introduction video
- Teaching philosophy
- Academic-year overview
- Course benefits
- How learning works
- Enrollment CTA
- Teaching-center information
- Contact details
- Footer and legal pages

The teacher must be able to edit these elements through the admin console.

No developer intervention should be required for ordinary content changes.

### Navigation

Include:

- Home
- About
- Courses
- Contact
- Login
- Join Us

For students with active subscriptions, show Start Studying.

### Interactive course selection

Join Us opens a page displaying three large course cards.

Initially, each card occupies roughly one-third of the available horizontal space.

On hover:

- The selected card smoothly expands to approximately two-thirds.
- The remaining cards shrink proportionally.
- Additional course information appears.
- Motion is smooth and premium.

On click:

- The selected card expands into the next page.
- The transition should feel like entering the card.
- Maintain visual continuity between the two pages.

Use Motion, shared-layout transitions, or appropriate View Transition APIs.

Provide mobile and reduced-motion alternatives.

### Course introduction pages

Each academic year must have its own page with:

- Introduction video
- Course description
- Educational goals
- Curriculum overview
- Monthly price
- Join button

Every element must be editable from the admin panel.

---

## 6. Student accounts and authentication

Implement a proper identity and access management system.

Use Better Auth or another mature, maintained authentication library.

Features:

- Student registration
- Email verification
- Login
- Logout
- Password recovery
- Secure session persistence
- Session revocation
- Rate limiting
- Account banning and suspension

### Registration data

Collect:

- Full name
- Email
- Password if password-based authentication is used
- Academic year
- Optional phone number
- Necessary privacy acknowledgments

Implement appropriate data protection for students who may be minors.

### Permanent student ID

Every student receives a permanent public identifier.

Example:

`STU-2026-000001`

Use an internal UUID as the actual database primary key.

The public identifier must:

- Be unique
- Never change
- Be searchable in the admin panel
- Be attached to payment records
- Remain stable when subscriptions renew

Never treat a student ID as an authentication secret.

### Roles and permissions

Implement server-side RBAC.

Roles:

- Guest
- Student
- Admin

Keep the architecture ready for future assistant-teacher roles.

Student course access depends on an active subscription entitlement.

A student may be registered but not subscribed.

---

## 7. Gmail is the initial email provider

Use Gmail from the beginning.

Do not replace it with a paid email provider during the initial implementation.

We expect up to 5,000 total student accounts, but not thousands of simultaneous registration emails under normal conditions.

Nevertheless, enforce provider limits and implement an appropriate delivery queue.

### Required email flows

- Registration OTP
- Verification resend
- Password recovery
- Payment-submission notification to the teacher
- Payment approval
- Payment rejection
- Important subscription notifications

### Email provider abstraction

Authentication and payment modules must use a provider-neutral email interface.

Provide:

- Gmail implementation
- Mailpit implementation for development
- Configurable provider selection
- Future adapter support for other SMTP/API providers, potentially including Lark if compatible

Do not tightly couple Better Auth or business logic to Gmail's implementation.

### Gmail operational rules

- Keep credentials in secrets/environment variables.
- Never commit Gmail application passwords.
- Use secure supported SMTP authentication or OAuth2.
- Use background workers for appropriate notifications.
- Track send failures.
- Respect provider rate limits.
- Implement exponential backoff.
- Avoid duplicate messages.
- Monitor daily sending volume.

Prioritize:

1. OTP and account recovery
2. Payment and security notifications
3. Subscription reminders
4. Noncritical messages

If the email provider cannot deliver within a useful OTP validity period, offer a safe resend flow instead of sending useless expired codes.

Provide admin-facing alerts when delivery is failing.

### Migration requirement

Switching email providers must not require redesigning the application.

Implement provider-specific configuration through environment variables.

Document how to migrate from Gmail to another SMTP or email API provider.

Do not introduce unnecessary subscription costs at launch.

---

## 8. Payment and enrollment workflows

Implement three payment methods:

- InstaPay
- Vodafone Cash
- Pay in Person

### Student workflow

1. Student selects academic year.
2. Student logs in or registers.
3. Student chooses payment method.
4. Student sees price and payment instructions.
5. Student transfers money or pays in person.
6. Student submits or reports payment.
7. Teacher reviews payment.
8. Teacher approves enrollment.
9. Student receives 30 days of access.

### Online manual transfers

Display:

- Course price in EGP
- Recipient information
- Copy-to-clipboard button
- Transfer instructions
- Student ID
- Optional transaction reference
- Optional receipt upload
- Payment Done button

All prices and payment account details must be editable in the administrator interface.

### Payment Done

Clicking Payment Done creates a pending payment claim.

It must:

- Verify student authentication.
- Validate the selected course.
- Persist the claim.
- Store relevant transaction information.
- Queue a notification to the teacher.
- Display Waiting for Confirmation.

The button must become unavailable for 72 hours after successful submission.

Enforce the cooldown on the backend, not just in the browser.

Use idempotency keys and database transactions to prevent duplicates.

Never activate a subscription automatically from a student's payment claim.

### Pay in Person

Display configurable teaching-center addresses, prices, and instructions.

The teacher must be able to search by student ID and manually confirm payment.

### Admin payment review

Provide:

- Pending payments queue
- Student information
- Transaction reference
- Receipt preview
- Selected course
- Price
- Submission timestamp
- Payment history
- Approve
- Reject
- Request clarification
- Add internal note

Record administrative actions.

---

## 9. Subscription system

A manually approved payment grants exactly 30 days of access.

For a new subscription, calculate the end date from approval.

For active renewals, preserve remaining time by extending the existing expiry date.

For expired subscriptions, start a new 30-day period at approval.

Store timestamps in UTC and display them in the Africa/Cairo timezone.

At expiration:

- Revoke access to paid educational materials.
- Deny protected API endpoints.
- Stop renewing authorized video sessions.
- Keep the student account.
- Preserve grades and learning progress.
- Show renewal options.

Expiry enforcement must happen during server-side authorization, not only through a scheduled job.

The teacher can:

- Grant access
- Extend access
- Renew subscriptions
- Revoke access
- Suspend accounts
- Ban users

Log these operations.

---

## 10. Database architecture

Use **PostgreSQL as the primary database**.

Do not introduce MongoDB without a clearly demonstrated requirement.

Use PostgreSQL for:

- Accounts
- Authentication-related business records
- Student profiles
- Academic years
- Courses
- Lessons
- Payments
- Subscriptions
- Assignments
- Grades
- Playback progress
- Announcements
- Messages
- Admin settings
- CMS content
- Audit history
- Media metadata

Use migrations, foreign keys, unique constraints, indexing, and transactions.

Do not store large video or image binaries inside PostgreSQL.

Store media in object storage and keep references in the database.

---

## 11. Local S3 object storage on Proxmox

This is a major infrastructure requirement.

We want to self-host media storage and retain ownership of our files.

### Preferred storage backend

Evaluate and preferably implement:

**SeaweedFS**

Repository:
https://github.com/seaweedfs/seaweedfs

Alternative:

**Garage**

Repository:
https://github.com/deuxfleurs-org/garage

Choose according to actual S3 feature requirements, maintenance, backup support, and deployment complexity.

Do not rely on the archived MinIO Community server as the default storage solution.

### Proxmox architecture

We want the option to host S3 storage inside a dedicated Linux VM on Proxmox.

Preferred approach:

- Proxmox physical host
- Linux VM
- Docker Engine
- S3-compatible storage service
- Persistent data disks
- Private networking
- Controlled storage access

Do not assume Proxmox has already been installed or configured.

The MVP must also support running the S3 service on the same Docker host as the application.

Provide both deployment modes:

**Mode A — All-in-one Docker**

All application services and S3 storage run on one Docker host.

**Mode B — External self-hosted S3**

Frontend, API, and workers run on an application host while S3 storage runs on a Proxmox VM.

Switch between modes through configuration, without changing application code.

### Storage buckets

Create logically separate storage areas such as:

- Public site images
- Teacher profile images
- Course thumbnails
- Private uploaded video originals
- Private processed video assets
- Private assignment files
- Private payment evidence
- Temporary processing files

Use private buckets for sensitive and paid content.

Public website assets may use intentionally public, cacheable URLs.

Do not publicly expose private storage endpoints, administration interfaces, or unrestricted file listings.

### Storage abstraction

Implement S3-compatible operations through a dedicated service abstraction.

Support:

- Upload
- Download where explicitly authorized
- Replace
- Delete
- List
- Metadata
- Multipart upload
- Signed upload permissions
- Signed access where appropriate

Never hardcode object storage endpoints throughout the application.

Use configuration such as:

```env
STORAGE_PROVIDER=s3
S3_ENDPOINT=
S3_REGION=
S3_ACCESS_KEY_ID=
S3_SECRET_ACCESS_KEY=
S3_PUBLIC_BUCKET=
S3_PRIVATE_BUCKET=
```

Provide migration documentation to another S3-compatible provider.

### Persistence and backup

Use persistent disks/volumes.

Document:

- Storage capacity planning
- Disk health checks
- Redundancy
- Separate backups
- Object integrity verification
- Recovery after disk failure
- Migration between hosts

Do not treat RAID, ZFS redundancy, or Proxmox snapshots as substitutes for independently verified backups.

A single-node storage service must be identified as a potential single point of failure.

---

## 12. Complete media management from the admin panel

The teacher must be able to upload, replace, edit, organize, and remove website media without using the terminal.

Build a real media library integrated into the admin dashboard.

### Supported media types

- Teacher profile photos
- Homepage banners
- Course thumbnails
- Introduction videos
- Paid lesson videos
- Announcement images
- PDF attachments
- Worksheets
- Assignment attachments
- Teaching-center photos
- Website illustrations
- Other approved downloadable educational documents

### Admin media library

Create an intuitive screen where the teacher can:

- Browse uploaded files
- Search by filename or purpose
- Filter by media type
- Upload files
- Replace existing files
- Edit descriptive metadata
- Preview media
- Select images for website sections
- Crop images
- Set focal points
- Update alt text
- Remove unused files
- View file size
- See upload and processing status

Make the UI easy for a nontechnical 50-year-old teacher.

### Image processing

Generate optimized image variants when appropriate.

Support:

- Responsive image sizes
- WebP/AVIF when practical
- Thumbnail generation
- Safe cropping
- Image compression
- Orientation correction
- Fallback images

Retain originals only where useful.

Do not allow unlimited unvalidated uploads.

Validate formats, sizes, and file contents.

### Safe replacement logic

When an admin replaces a picture or video, update the associated media reference reliably.

Avoid breaking content that references an old asset.

Support a controlled rollback or revision mechanism for important published content.

Do not automatically delete files still referenced by existing records.

---

## 13. Fully editable website — built-in CMS

This is a mandatory feature.

The teacher must be able to manage the public website directly from the admin panel.

Build a lightweight, integrated CMS rather than requiring code edits.

### Editable homepage sections

Allow editing:

- Teacher name
- Portrait
- Main headline
- Subtitle
- Biography
- Introductory video
- Teaching philosophy
- Educational experience
- Course descriptions
- Course thumbnails
- Call-to-action text
- Contact details
- Footer content

### Editable course pages

For each academic year:

- Title
- Introduction
- Description
- Introduction video
- Thumbnail
- Curriculum summary
- Monthly price
- Learning outcomes
- Lesson ordering
- Published status

### Editable contact information

- Phone number
- Email address
- Social links
- Teaching-center addresses
- Business hours
- Map links
- Payment details

### CMS editor experience

Provide intuitive forms and controlled content blocks.

The teacher must be able to:

- Edit text directly
- Select or upload images
- Replace videos
- Reorder supported sections
- Preview before publishing
- Save drafts
- Publish changes
- Revert selected changes
- Manage Arabic and English translations

Use a constrained block-based editor that preserves the design system.

Do not provide arbitrary executable HTML or JavaScript insertion.

### Localization

The CMS must support English and Arabic content independently.

If a translation is missing, use a clearly documented fallback strategy and flag missing translations to the admin.

Changing language must not silently overwrite another language's content.

### SEO management

Include editable:

- Page title
- Meta description
- Social sharing image
- Open Graph information
- URL slug when appropriate

Create proper localized metadata and canonical links.

### Important

The CMS must persist content changes to PostgreSQL.

Images and videos must be stored in S3-compatible storage.

Publishing changes must update the public website without rebuilding Docker containers or redeploying application code.

Do not hardcode content that the teacher is expected to manage.

---

## 14. Video upload, processing, and playback

The teacher must be able to upload videos from the admin dashboard.

Do not require command-line video management.

### Video processing pipeline

When a video is uploaded:

1. Authenticate administrator.
2. Validate file format and size.
3. Upload the original into private object storage.
4. Create a media-processing database record.
5. Queue an FFmpeg processing job.
6. Generate optimized HLS playback assets.
7. Generate a thumbnail.
8. Store HLS files in private object storage.
9. Update processing status.
10. Allow the teacher to publish the lesson when processing succeeds.

Use asynchronous processing.

Display upload percentage, encoding status, success, and error states.

Implement retries for recoverable failures.

### Streaming

Use HLS.js or another properly justified player.

Support:

- Adaptive quality
- Automatic resume
- Playback speed
- Fullscreen
- Lesson navigation
- Playback progress
- Mobile compatibility
- Low-bandwidth playback

Consider output resolutions such as 360p, 480p, and 720p, depending on source quality.

Avoid unnecessary transcoding into resolutions above the source.

---

## 15. Video protection — no normal downloading

The teacher does not want students to download paid videos.

Implement realistic layered protection.

The security objective is to prevent direct public downloads, unauthorized access, and casual content sharing.

### Mandatory protections

- Never expose original MP4 files publicly.
- Do not provide a video Download button.
- Store paid videos in private S3 buckets.
- Require authenticated sessions.
- Verify active course subscriptions.
- Authorize HLS manifests and media segments.
- Use short-lived playback authorization.
- Do not expose permanent reusable media links.
- Prevent access to videos from other academic years.
- Revoke authorization when subscriptions expire.
- Restrict simultaneous playback sessions where appropriate.
- Add logging for suspicious access attempts.

### Dynamic watermark

During playback, overlay a discreet watermark containing:

- Permanent student ID
- Optional partial account identifier

Move the watermark periodically.

Avoid exposing complete personal email addresses unnecessarily.

### Practical security limits

Do not pretend that disabling right-click prevents downloading.

Do not rely on the HTML video player's controls as a security boundary.

No standard browser-only implementation can fully prevent screen recording or extraction by a sufficiently determined user.

Document optional future DRM integration separately.

### Optional future delivery alternatives

Evaluate:

- Cloudflare Stream
- DRM-enabled providers
- CDN-backed private streaming

Keep the delivery implementation replaceable.

Do not require external paid streaming during the MVP unless self-hosting proves unsuitable.

---

## 16. Student learning dashboard

Once the subscription is active, the student sees Start Studying.

The learning dashboard must have four primary areas:

1. Videos
2. Assignments
3. Announcements
4. Communicate

### Videos

Organize content as:

Academic Year → Module → Chapter → Lesson.

Provide:

- Lesson lists
- Thumbnails
- Video player
- Continue Watching
- Completion percentage
- Previous/next lesson
- Lesson descriptions
- Attachments

### Video analytics

Track:

- Video started
- Paused
- Resumed
- Progress intervals
- Last playback position
- Estimated unique watch time
- Completion state

A seek to the end must not automatically mean that a student watched the entire lesson.

Use a configurable completion threshold, initially 90%.

Clearly distinguish playback telemetry from proof of attention.

### Assignments

Allow:

- Multiple-choice questions
- Short answers
- File submissions
- Deadlines
- Automatic grading where appropriate
- Manual grading
- Teacher feedback
- Grade history

### Announcements

Allow the teacher to publish announcements for all students or a selected academic year.

Include pinned announcements and optional attachments.

### Communicate

Use private teacher-student support tickets initially.

Students can ask questions and receive replies.

Do not add unnecessary public chat functionality in the MVP.

---

## 17. Teacher admin dashboard

The admin panel must be included in the initial implementation.

Use a separate production subdomain:

`admin.example.com`

The different hostname is organizational, not a substitute for authorization.

### Admin security

- No public admin registration
- Secure initial admin provisioning
- Strong password
- Mandatory TOTP two-factor authentication
- Secure sessions
- Rate limiting
- Server-side role enforcement
- Audit logs
- Session timeout

### UX priority

The administrator is approximately 50 years old and may not be technically experienced.

Build a clean interface with:

- Simple navigation
- Clearly named controls
- Large interaction targets
- Readable tables
- Search
- Filters
- Confirmation dialogs
- Undo or recovery where appropriate
- Clear help text

Avoid technical terminology unless necessary.

### Admin menu

Create a logical navigation system:

- Overview
- Students
- Payments
- Subscriptions
- Courses
- Videos
- Assignments
- Exams and Grades
- Announcements
- Messages
- Website Editor
- Media Library
- Teaching Centers
- Settings

### Overview

Display:

- Registered students
- Active subscriptions
- Pending payment approvals
- Expired subscriptions
- Verified revenue
- Course enrollment breakdown
- Video engagement
- Outstanding assignment grading
- Recent activity

### Student management

Search by name, email, student ID, year, and status.

Student profiles must include:

- Personal details
- Student ID
- Enrollment
- Subscription status
- Payment history
- Lesson progress
- Video analytics
- Grades
- Assignment history
- Communication history
- Admin notes

Actions:

- Grant access
- Approve payment
- Renew
- Extend
- Revoke
- Ban
- Unban
- Change year
- Correct information
- Controlled deletion/anonymization

### Content control

The teacher must independently manage all three academic years.

All website images, lesson videos, downloadable documents, and public descriptions must be editable without programmer intervention.

The teacher must also be able to add new lessons and organize course chapters.

---

## 18. Demo content — required immediately

The first successful deployment must not display an empty website.

Provide an attractive, realistic demonstration populated with synthetic data.

### Demo teacher

Use a clearly fictional placeholder teacher profile.

Include:

- Placeholder name
- Demonstration biography
- Example teaching introduction
- Demonstration course descriptions
- Neutral or properly licensed placeholder portrait/illustration

Do not present fictional credentials or teaching achievements as verified facts.

### Demo courses

Seed all three academic years.

Each should contain realistic sample modules, chapters, and lessons relevant to English learning.

Examples may include:

- Grammar fundamentals
- Reading comprehension
- Vocabulary
- Writing skills
- Exam preparation
- Practice examinations

Use sample lesson titles, descriptions, and configurable EGP prices.

The prices are placeholders only.

### Demo videos

Provide a working media-player demonstration.

Use either:

- An original programmatically generated short sample video
- A clearly licensed sample media asset
- Another legally redistributable test asset

Do not use copyrighted third-party lessons without permission.

Ensure the complete upload-processing-playback pipeline can be tested.

### Demo data

For development and demonstration, create:

- Sample students
- Sample subscriptions
- Sample pending payments
- Sample approved payments
- Sample announcements
- Sample assignments
- Sample grades
- Sample video progress
- Sample support tickets

Use synthetic identities and clearly mark all demo records.

### Demo admin functionality

The demo must allow us to:

- Change the teacher's photograph
- Edit biography
- Replace the homepage banner
- Edit course prices
- Upload a video
- Add a lesson
- Edit a course description
- Publish an announcement
- Approve a test payment
- Activate a test subscription
- View example analytics

Every change must persist through an application restart.

### Safe production transition

Provide separate commands for:

- Initial development/demo seeding
- Normal production initialization

Never automatically create fictional students or paid subscriptions in production.

Provide a safe way to reset demonstration content before launch.

Seed operations must be idempotent.

Do not ship known demo passwords as production credentials.

The first real administrator must be securely provisioned.

---

## 19. Application architecture

Unless research demonstrates a clearly better solution, use:

### Frontend

- Next.js
- React
- TypeScript
- Tailwind CSS
- shadcn/ui
- Motion
- next-intl

### Backend

- Hono or a justified equivalent
- TypeScript
- Better Auth
- PostgreSQL
- Prisma or a maintained equivalent
- Zod

### Infrastructure

- Redis
- Background worker
- SeaweedFS or an approved S3-compatible backend
- FFmpeg
- HLS.js
- Caddy or Traefik
- Docker Compose
- Mailpit for development

Prefer a modular monolith.

Do not unnecessarily split the application into dozens of microservices.

### Suggested repository layout

```text
edtech-platform/
├── apps/
│   ├── web/
│   ├── api/
│   └── worker/
├── packages/
│   ├── ui/
│   ├── shared/
│   ├── auth/
│   ├── storage/
│   └── email/
├── prisma/
├── infra/
│   ├── docker/
│   ├── proxy/
│   ├── storage/
│   └── proxmox/
├── scripts/
├── docs/
├── compose.yml
├── compose.dev.yml
├── .env.example
└── README.md
```

Adjust structure according to genuine architectural needs.

---

## 20. Reliability, security, and error handling

Implement proper handling of:

- Invalid or expired OTPs
- Repeated logins
- Suspicious authentication attempts
- Gmail delivery failures
- Interrupted uploads
- Media transcoding failures
- S3 storage outages
- Payment submission duplicates
- Duplicate admin approvals
- Subscription expiry
- Session expiration
- Unauthorized video access
- Database interruptions
- Worker restarts
- Network failures
- Missing media files
- Invalid admin edits

Use:

- Structured logs
- Request IDs
- Clear error responses
- Retry policies
- Idempotency
- Transactional database operations
- Audit history
- Health checks
- Persistent job queues where appropriate

For important notifications, consider a transactional outbox pattern.

Implement basic metrics and operational health indicators.

Security must include appropriate input validation, SQL injection protection, XSS prevention, CSRF mitigation, secure cookies, rate limiting, protected secrets, and media authorization.

Review privacy obligations applicable to Egyptian students, including minors.

Do not expose student records or payment receipts publicly.

---

## 21. Capacity planning for 5,000 students

Design for a maximum expected population of approximately 5,000 registered students.

Do not assume 5,000 simultaneous video viewers.

Provide practical tests for representative concurrency levels, such as:

- 25 simultaneous video viewers
- 100 simultaneous video viewers
- 250 simultaneous video viewers

Measure and document:

- HTTP response times
- PostgreSQL load
- Redis performance
- Media throughput
- Total outbound bandwidth
- CPU utilization
- RAM utilization
- Video worker performance
- Storage latency
- Error rates

Do not invent benchmark results.

If the test environment cannot support representative loads, provide reproducible scripts and clearly identify untested assumptions.

Before recommending public video delivery from a Proxmox server, assess:

- Available internet upload bandwidth
- Public IP and CGNAT
- Storage performance
- Disk capacity
- Reliability
- Power availability
- Connectivity to students in Egypt
- CDN requirements

An inexpensive self-hosted S3 server does not automatically guarantee sufficient internet bandwidth for hundreds of simultaneous video streams.

Plan to add a CDN or move the streaming delivery layer independently if necessary.

---

## 22. Deployment and Proxmox migration

Everything must run in Docker Compose initially.

Provide a working all-in-one deployment.

It must include the application, database, required workers, object storage, and reverse proxy.

Use:

- Pinned container image versions
- Persistent volumes
- Non-root processes where supported
- Service health checks
- Internal networking
- Restart policies
- Secure secrets
- Database migration procedures
- Backup and restore instructions

Do not expose PostgreSQL, Redis, or private object storage administration publicly.

### Proxmox-ready deployment

Prepare an optional architecture where:

**Application VM**

Runs frontend, API, authentication, reverse proxy, and workers.

**Database service**

Runs PostgreSQL with persistent volumes and tested backups.

**Storage VM**

Runs SeaweedFS with storage disks and private S3 connectivity.

These roles may initially share one VM if resources and reliability requirements justify that decision.

Do not create multiple VMs solely for architectural decoration.

Do not install Docker directly onto the Proxmox hypervisor as the default application deployment strategy.

Use Linux VMs.

Ensure storage endpoint changes require only configuration updates.

Document moving the database, object storage, and application containers between hosts.

---

## 23. Testing and quality assurance

Implement real automated tests.

Use Playwright for browser scenarios.

Test:

- Registration
- Gmail OTP and development email verification
- Login and logout
- Language detection
- English/Arabic switching
- RTL rendering
- Course card transitions
- Payment submission
- Three-day cooldown
- Admin approval
- Thirty-day subscriptions
- Renewal
- Expiration
- Banned accounts
- Unauthorized content access
- Video streaming authorization
- Video progress
- Video upload
- Failed transcoding recovery
- Image replacement
- Homepage editing
- Course price editing
- Draft and publish
- Assignments
- Grades
- Announcements
- Student communication
- Demo seeding
- Database persistence
- Docker restart persistence
- Storage migration compatibility
- Mobile layouts

Use test clocks for subscription expiry and cooldown cases.

Take real screenshots of major pages.

Review visual quality at desktop and mobile sizes.

Test Arabic layouts separately.

Fix discovered defects.

---

## 24. Required documentation

Generate:

- `README.md`
- `docs/architecture.md`
- `docs/design-research.md`
- `docs/design-system.md`
- `docs/database.md`
- `docs/authentication.md`
- `docs/payments.md`
- `docs/subscriptions.md`
- `docs/email-providers.md`
- `docs/video-security.md`
- `docs/media-management.md`
- `docs/cms-admin-guide.md`
- `docs/s3-storage.md`
- `docs/proxmox-deployment.md`
- `docs/backups-and-recovery.md`
- `docs/load-testing.md`
- `docs/security-review.md`
- `.env.example`

Document how to:

1. Launch the entire platform.
2. Access the demo website.
3. Securely create the initial admin.
4. Open the admin console.
5. Replace teacher photographs.
6. Edit the public homepage.
7. Upload a new introduction video.
8. Add courses and lessons.
9. Change monthly prices.
10. Configure Gmail.
11. Review pending payments.
12. Approve a student subscription.
13. Replace demo data with real content.
14. Back up and restore PostgreSQL.
15. Back up and restore S3 media.
16. Move S3 storage to Proxmox.
17. Migrate from Gmail to another email provider.
18. Deploy for production.

---

## 25. Development workflow and token efficiency

Use an efficient engineering workflow.

### Stage 1

Research the reference sites, reusable GitHub projects, storage solutions, and authentication libraries.

Choose the architecture and document it.

### Stage 2

Build the Docker infrastructure, database, authentication, Gmail adapter, and S3 storage integration.

Verify persistence and service connectivity.

### Stage 3

Build the visual design system, bilingual routing, homepage, and interactive course selection.

### Stage 4

Build the integrated CMS and admin media manager.

Seed attractive demo content.

### Stage 5

Implement student registration, email verification, payment claims, and manual subscription approval.

### Stage 6

Implement protected video uploading, processing, storage, playback, and learning progress.

### Stage 7

Implement assignments, grades, announcements, and communication.

### Stage 8

Complete the administrator dashboard, testing, backups, security, and deployment documentation.

Develop complete vertical slices.

Do not produce disconnected pages with fake API responses and present them as finished.

Reuse established libraries where sensible.

Avoid rewriting working components without justification.

Do not stop after creating the architecture.

Build, run, test, debug, and refine the actual application.

If a tool or environment limitation prevents implementation, clearly describe the limitation and what remains incomplete.

---

## 26. Definition of Done

The implementation may be described as complete only when:

- Docker Compose launches the application successfully.
- PostgreSQL persists real data.
- S3-compatible media storage works.
- Media survives container restarts.
- Gmail-based email verification works when configured.
- Students can register and log in.
- Permanent student IDs are generated.
- English and Arabic work correctly.
- Browser language detection works.
- Public website content is editable.
- The administrator can replace photos and videos.
- The administrator can edit prices and course descriptions.
- Demo content is available in development.
- Production initialization does not expose demo accounts.
- Student payment claims are persisted.
- The 72-hour cooldown is enforced.
- Admin payment approval works.
- Thirty-day subscription access works.
- Subscription expiration is enforced.
- Paid video originals are private.
- Protected video streaming works.
- Unauthorized students cannot access paid videos.
- Video progress tracking works.
- Assignments and grades persist.
- Announcements and student communication work.
- The admin dashboard manages students and content.
- Backup and restoration procedures are functional.
- Automated tests pass.
- The system is ready for future Proxmox hosting.

Clearly report any incomplete items.

Never misrepresent demo functionality as a working production integration.

---

# FINAL EXECUTION DIRECTIVE

Build a distinctive, premium bilingual educational business platform with a complete administrator-controlled content management system.

The teacher should be able to manage the entire educational website without writing code.

The system should comfortably support growth toward 5,000 registered students, subject to measured concurrency and video bandwidth capacity.

Use Gmail initially, with clean provider migration.

Use PostgreSQL for structured records and self-hosted S3-compatible storage for images, videos, and documents.

Make S3 deployable inside Docker now and on a dedicated Proxmox VM when desired.

Use synthetic, attractive demo content that can be replaced later.

Keep paid videos private and implement meaningful streaming authorization and anti-sharing measures.

Prioritize originality, usability, maintainability, security, and functional completeness.

**Research the relevant projects, choose a sensible architecture, build the complete application, start it in Docker, test all critical workflows, and document deployment.**

Do not deliver a generic template.

Do not deliver a static demonstration.

Build a real product.