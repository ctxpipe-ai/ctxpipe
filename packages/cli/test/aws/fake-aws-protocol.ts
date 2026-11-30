// The AWS wire formats that the msw fakes of the `aws` command tests share.

import { HttpResponse } from "msw"

/** An answer of an AWS query protocol API (STS, CloudFormation, Auto Scaling, RDS, Route 53). */
export const xml = (body: string, status = 200) =>
  new HttpResponse(`<?xml version="1.0" encoding="UTF-8"?>${body}`, {
    status,
    headers: { "content-type": "text/xml" },
  })

/** An error of an AWS query protocol API. */
export const queryError = (code: string, message: string, status = 400) =>
  xml(
    `<ErrorResponse><Error><Type>Sender</Type><Code>${code}</Code><Message>${message}</Message></Error><RequestId>1</RequestId></ErrorResponse>`,
    status,
  )

/** The operation of a JSON protocol call, from its X-Amz-Target header. */
export const target = (request: Request) =>
  request.headers.get("x-amz-target")?.split(".").pop() ?? ""
