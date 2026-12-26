# Large uploads to your own storage — setup for the storage owner

A space connected to its own S3-compatible bucket can take files over 25 MB, up to 50 GB, straight from
the browser. The file goes to your bucket in parts. Canopy never handles the bytes, and neither the
browser nor Canopy's code ever holds the key: the platform signs every link itself. Files up to 25 MB
still upload the ordinary way.

Everything below uses placeholders. Replace `BUCKET`, `PREFIX` (the folder Canopy is connected to, for
example `family/`, or empty for the whole bucket) and `https://APP_ORIGIN` (the address you open Canopy
at) with your own values.

## 1. A key for large uploads

The connection keeps a second key pair just for large uploads, in **Access key ID for large uploads**
and **Secret access key for large uploads**. The same key pair as the connection's works. A key with only
the rights below is safer. It needs, on `BUCKET` under `PREFIX` only:

| Right | Used for |
| --- | --- |
| `s3:PutObject` | starting an upload, sending each part, and finishing it |
| `s3:AbortMultipartUpload` | calling an upload off |
| `s3:ListMultipartUploadParts` | going on with an upload: which parts arrived |
| `s3:GetObject` | checking that a single-part upload arrived, and that the name is free before finishing |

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

It needs no right to delete or list the bucket. The connection's own key keeps doing that, as today.

## 2. A CORS rule for Canopy's address

The browser sends the parts to the bucket itself, so the bucket must allow Canopy's address, and only
that address. The browser only sends `PUT` requests there, and reads each part's `ETag`:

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

Setting CORS replaces the bucket's whole CORS configuration. If the bucket already has rules (another
application may use them), read them first (`aws s3api get-bucket-cors --bucket BUCKET`) and add this rule
to them, then set them all together.

With AWS: `aws s3api put-bucket-cors --bucket BUCKET --cors-configuration '{"CORSRules": [ …the existing rules, and the rule above… ]}'`.
With MinIO: `mc cors set ALIAS/BUCKET cors.xml` (the same rule as XML).

Without this rule every part is refused by the browser, and Canopy says the connection to the storage
was lost, naming CORS as the likely cause when it stops at once each time. Nothing is written.

## 3. A lifecycle rule for unfinished uploads

Calling an upload off asks the storage to drop what arrived, but if the connection drops while it does,
the parts stay. An upload that is simply left (a closed laptop, say) keeps its parts too. Either way they
are invisible in the bucket's listing but billed until the upload is aborted. An upload can be gone on
with for a day; after 7 days, let the bucket clear it, uploads that were called off included:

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

Setting the lifecycle configuration replaces all of it. If the bucket already has rules (expiry or
transitions), read them first (`aws s3api get-bucket-lifecycle-configuration --bucket BUCKET`) and add this
rule to their `Rules`, then set them all together.

With AWS: `aws s3api put-bucket-lifecycle-configuration --bucket BUCKET --lifecycle-configuration file://lifecycle.json`.
MinIO needs no rule: it clears stale multipart uploads on its own (its `api stale_uploads_expiry`,
24 hours by default).

## 4. In Canopy and on the platform

1. Large uploads are switched on for the platform. Until they are, Canopy says that sending files this
   large *is not switched on yet*, and nothing is sent.
2. Connect the space's storage again, with the key from step 1 in the two fields for large uploads.
3. The connected folder must allow writing. It is connected to read by default; its owner sets it to read
   and write where the space's storage is connected. Until then Canopy says the platform only lets this
   space read its storage.

## What lands, and where

- **Nothing until it is finished.** After the last part the browser asks for the upload to be finished;
  until that has gone through, nothing is in the folder. The file then appears in its folder at once,
  exactly once. A file larger than the space copies in, or one outside the backup folders, is listed and
  opened from the bucket, as any such file is.
- **Going on after a stop.** If the page was closed or the connection lost, choose the same file again for
  the same folder, in the same browser, signed in as the same person: the parts already sent are kept, and
  only what is missing is sent. Another person signed in on that browser never goes on with it.
- **Never over another file.** An upload never replaces a file with the same name: one whose name a file,
  a file in the trash or a folder there already has is refused before anything is sent, and the storage is
  asked again just before the upload is finished.
- **Into the folder as it is at completion.** If the folder is renamed, moved or deleted while the file is
  being sent, or who may see it changes (it becomes, or stops being, a folder only the space's owners see),
  or the person may no longer add files to it, the upload is refused at its next step and nothing is added.
  Canopy then tries to call off what arrived; where it can't (the connection drops, say), the lifecycle rule
  in section 3 clears it. Start the upload again where the file should go. Canopy puts a finished file in the
  folder it was started in, found by that folder's id, never in another folder that has the old name.
- **One short window stays open.** If the folder is renamed on the storage in the seconds between the
  finish being let through and the storage completing the upload, the object is written at its old key.
  Canopy does not put it anywhere then, but its next look at the bucket lists the object where that key now
  is, as it does any object in the bucket: in a folder that has taken the old name, if there is one.
