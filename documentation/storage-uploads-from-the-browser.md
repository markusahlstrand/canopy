# Uploads from the browser to your own storage — setup for the storage owner

A space connected to its own S3-compatible bucket can take files of any size, up to 50 GB, straight
from the browser. The file goes to your bucket in parts. Canopy never handles the bytes, and neither
the browser nor Canopy's code ever holds the key: the platform signs every link itself. Files up to
25 MB still upload the ordinary way.

Everything below uses placeholders. Replace `BUCKET`, `PREFIX` (the folder Canopy is connected to,
for example `family/`, or empty for the whole bucket) and `https://APP_ORIGIN` (the address you open
Canopy at) with your own values.

## 1. An upload key

The connection keeps a second key pair just for uploads, in **Upload access key ID** and **Upload
secret access key**. The same key pair as the connection's will work. A key with only the rights
below is safer. It needs, on `BUCKET` under `PREFIX` only:

| Right | Used for |
| --- | --- |
| `s3:PutObject` | starting an upload, sending each part, and finishing it |
| `s3:AbortMultipartUpload` | cancelling an upload |
| `s3:ListMultipartUploadParts` | resuming: which parts arrived |
| `s3:GetObject` | checking that a single-part upload arrived |

An example policy for AWS (other S3-compatible storage takes the same document):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts", "s3:GetObject"],
      "Resource": "arn:aws:s3:::BUCKET/PREFIX*"
    }
  ]
}
```

It needs no rights to delete or list the bucket. The connection's own key keeps doing that, as today.

## 2. A CORS rule for Canopy's address

The browser sends the parts to the bucket itself, so the bucket must allow Canopy's address, and only
that address:

```json
[
  {
    "AllowedOrigins": ["https://APP_ORIGIN"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["content-type", "content-md5", "x-amz-*"],
    "ExposeHeaders": ["ETag"],
    "MaxAgeSeconds": 3600
  }
]
```

With AWS: `aws s3api put-bucket-cors --bucket BUCKET --cors-configuration '{"CORSRules": [ …the rule above… ]}'`.
With MinIO: `mc cors set ALIAS/BUCKET cors.xml` (the same rule as XML).

Without this rule, Canopy says *"The storage refused this page. Its CORS rule must allow this site"*,
and nothing is written.

## 3. A lifecycle rule for unfinished uploads

Cancelling an upload asks the storage to abort it, but that is not guaranteed to happen at once: if the
connection drops while it cancels, the parts stay. An upload that is simply left (a closed laptop, say)
keeps its parts too. Either way they are invisible but billed until the upload is aborted. You can resume
an upload for a day. After 7 days, let the bucket clear it, cancelled uploads included:

```json
{
  "Rules": [
    {
      "ID": "abort-unfinished-uploads",
      "Status": "Enabled",
      "Filter": { "Prefix": "PREFIX" },
      "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 7 }
    }
  ]
}
```

With AWS: `aws s3api put-bucket-lifecycle-configuration --bucket BUCKET --lifecycle-configuration file://lifecycle.json`.
MinIO needs no rule: it clears stale multipart uploads on its own (its `api stale_uploads_expiry`,
24 hours by default).

## 4. In Canopy

1. Enter the upload key in the connection's settings (step 1).
2. The connected folder must allow writing. It is connected to read by default, and its owner sets it
   to read and write where the space's storage is connected. Until then Canopy says *"This folder's
   storage is connected to read only."*
3. Open the space's storage connection and save it once, with its folder and backup folders as they
   are. This stores the bucket's address the uploads go to. A connection made before uploads from the
   browser existed has not stored it yet.

The bucket's name must be a plain DNS-style name (lower case, digits, `.` and `-`). Under another name
the connection keeps syncing as before, but it takes no uploads from the browser.

## What lands

After the last part, the browser asks the platform to finish the upload; until that has gone through,
nothing is in the folder. Keep the page open until the upload says it is done. If it was closed before
that, choose the same file again in the same folder: the parts already sent are kept, and only the
finish (and any missing part) is sent. Left unfinished, the parts stay billed until the lifecycle rule
above removes them.

Once finished, the space reads the folder from the bucket at once. The file appears in its folder
exactly once, as any file in the bucket does, also when the page was closed while the finish was on its
way: the space's ordinary reading of the bucket lands it then. A file larger than the space copies in (50 MB),
or one outside the backup folders, is listed and opened from the bucket, as any such file is.
