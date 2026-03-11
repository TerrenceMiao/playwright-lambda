#!/usr/bin/env node
import "source-map-support/register";
import * as cdk from "aws-cdk-lib";
import { PlaywrightStack } from "../lib/playwright-stack";

const app = new cdk.App();

new PlaywrightStack(app, "PlaywrightStack", {
  env: {
    account: process.env.CDK_DEFAULT_ACCOUNT,
    region: process.env.CDK_DEFAULT_REGION ?? "us-east-1",
  },
  description: "Playwright browser testing on AWS Lambda",
});