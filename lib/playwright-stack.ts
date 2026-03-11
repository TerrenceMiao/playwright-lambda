import * as cdk from "aws-cdk-lib";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as apigateway from "aws-cdk-lib/aws-apigateway";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as events from "aws-cdk-lib/aws-events";
import * as targets from "aws-cdk-lib/aws-events-targets";
import { Construct } from "constructs";
import * as path from "path";

export class PlaywrightStack extends cdk.Stack {
  public readonly apiUrl: cdk.CfnOutput;

  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // ── S3 bucket for screenshots & test artifacts ──────────────────────
    const artifactsBucket = new s3.Bucket(this, "PlaywrightArtifacts", {
      bucketName: `playwright-artifacts-${this.account}-${this.region}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      lifecycleRules: [
        {
          // Auto-expire screenshots after 30 days
          expiration: cdk.Duration.days(30),
          prefix: "screenshots/",
        },
        {
          expiration: cdk.Duration.days(90),
          prefix: "reports/",
        },
      ],
      cors: [
        {
          allowedMethods: [s3.HttpMethods.GET],
          allowedOrigins: ["*"],
          allowedHeaders: ["*"],
        },
      ],
    });

    // ── Lambda Layer: Chromium binary (published public layer) ───────────
    // @sparticuz/chromium publishes pre-built Lambda layers — use the ARN
    // for your region from: https://github.com/Sparticuz/chromium/releases
    const chromiumLayer = lambda.LayerVersion.fromLayerVersionArn(
      this,
      "ChromiumLayer",
      // Chromium v131 for Node 20 / x86_64 in us-east-1
      // Update this ARN for your region:
      // https://github.com/Sparticuz/chromium/blob/main/examples/aws-cdk/lib/aws-cdk-stack.ts
      `arn:aws:lambda:${this.region}:764866452798:layer:chrome-aws-lambda:47`
    );

    // ── CloudWatch Log Group with retention ─────────────────────────────
    const logGroup = new logs.LogGroup(this, "PlaywrightLogs", {
      logGroupName: "/aws/lambda/playwright-tests",
      retention: logs.RetentionDays.ONE_MONTH,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // ── Lambda Function ──────────────────────────────────────────────────
    const playwrightFn = new lambda.Function(this, "PlaywrightFunction", {
      functionName: "playwright-web-tester",
      runtime: lambda.Runtime.NODEJS_20_X,
      architecture: lambda.Architecture.X86_64, // Chromium layer is x86_64
      handler: "handler.handler",

      // Bundle the lambda/src directory — use NodejsFunction for esbuild
      // or a plain Code.fromAsset pointing to a pre-built dist/
      code: lambda.Code.fromAsset(path.join(__dirname, "../lambda"), {
        bundling: {
          // Use esbuild via Docker for consistent Lambda-compatible output
          image: lambda.Runtime.NODEJS_20_X.bundlingImage,
          command: [
            "bash",
            "-c",
            [
              // Ensure npm cache is writable inside bundling container.
              "npm ci --cache=/tmp/.npm --no-audit --no-fund --userconfig=/asset-input/.npmrc",
              // Keep playwright-core as a runtime dependency so its package layout remains intact.
              "npx esbuild src/handler.ts --bundle --platform=node --target=node20 --outfile=/asset-output/handler.js --external:@sparticuz/chromium --external:playwright-core --external:chromium-bidi --external:chromium-bidi/*",
              "cp package.json /asset-output/package.json",
              "cp -R node_modules /asset-output/node_modules",
            ].join(" && "),
          ],
          // Mount node_modules from the layer instead of bundling chromium
          environment: {
            HOME: "/tmp",
            NPM_CONFIG_CACHE: "/tmp/.npm",
            NPM_CONFIG_USERCONFIG: "/asset-input/.npmrc",
            NODE_ENV: "production",
          },
        },
      }),

      layers: [chromiumLayer],

      // Chromium needs headroom — 1.5 GB is the sweet spot
      memorySize: 1536,
      timeout: cdk.Duration.seconds(120),
      ephemeralStorageSize: cdk.Size.mebibytes(1024), // For /tmp screenshots

      environment: {
        ARTIFACTS_BUCKET: artifactsBucket.bucketName,
        AWS_NODEJS_CONNECTION_REUSE_ENABLED: "1",
        NODE_ENV: "production",
      },

      logGroup,

      // Concurrency: prevent Chromium from overwhelming Lambda
      reservedConcurrentExecutions: 10,
    });

    // ── Grant Lambda write access to S3 ─────────────────────────────────
    artifactsBucket.grantReadWrite(playwrightFn);

    // ── Grant Lambda permission to write X-Ray traces ────────────────────
    playwrightFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ["xray:PutTraceSegments", "xray:PutTelemetryRecords"],
        resources: ["*"],
      })
    );

    // ── API Gateway ──────────────────────────────────────────────────────
    const api = new apigateway.RestApi(this, "PlaywrightApi", {
      restApiName: "Playwright Test Runner",
      description: "Triggers Playwright browser tests via HTTP",
      deployOptions: {
        stageName: "prod",
        // Enable detailed metrics & logging
        metricsEnabled: true,
        loggingLevel: apigateway.MethodLoggingLevel.INFO,
        dataTraceEnabled: false,
        throttlingRateLimit: 10,   // requests/sec
        throttlingBurstLimit: 20,
      },
      defaultCorsPreflightOptions: {
        allowOrigins: apigateway.Cors.ALL_ORIGINS,
        allowMethods: ["GET", "POST"],
      },
    });

    const testResource = api.root.addResource("test");

    // GET /test?url=https://example.com
    testResource.addMethod(
      "GET",
      new apigateway.LambdaIntegration(playwrightFn, {
        timeout: cdk.Duration.seconds(29), // API GW max is 29s
        // For longer runs, use async invoke (below)
      }),
      {
        requestParameters: {
          "method.request.querystring.url": false, // optional
        },
      }
    );

    // POST /test — accepts JSON body { url, checks[] }
    testResource.addMethod(
      "POST",
      new apigateway.LambdaIntegration(playwrightFn, {
        timeout: cdk.Duration.seconds(29),
      })
    );

    // ── Async endpoint: invoke Lambda without waiting ────────────────────
    // For full test suites that exceed API GW's 29s timeout
    const asyncResource = api.root.addResource("test-async");
    const asyncIntegration = new apigateway.AwsIntegration({
      service: "lambda",
      path: `2015-03-31/functions/${playwrightFn.functionArn}/invocations`,
      options: {
        requestParameters: {
          // InvocationType: Event = fire-and-forget
          "integration.request.header.X-Amz-Invocation-Type": "'Event'",
        },
        integrationResponses: [
          { statusCode: "202", responseTemplates: { "application/json": '{"message":"Test run started. Check S3 for results."}' } },
        ],
        passthroughBehavior: apigateway.PassthroughBehavior.WHEN_NO_MATCH,
        credentialsRole: new iam.Role(this, "ApiGwInvokeRole", {
          assumedBy: new iam.ServicePrincipal("apigateway.amazonaws.com"),
          inlinePolicies: {
            InvokeLambda: new iam.PolicyDocument({
              statements: [
                new iam.PolicyStatement({
                  actions: ["lambda:InvokeFunction"],
                  resources: [playwrightFn.functionArn],
                }),
              ],
            }),
          },
        }),
      },
    });

    asyncResource.addMethod("POST", asyncIntegration, {
      methodResponses: [{ statusCode: "202" }],
    });

    // ── EventBridge: scheduled synthetic monitoring ──────────────────────
    // Run tests every 5 minutes against your production URL
    const scheduledRule = new events.Rule(this, "SyntheticMonitoring", {
      ruleName: "playwright-synthetic-monitoring",
      description: "Run Playwright smoke tests every 5 minutes",
      schedule: events.Schedule.rate(cdk.Duration.minutes(5)),
    });

    scheduledRule.addTarget(
      new targets.LambdaFunction(playwrightFn, {
        event: events.RuleTargetInput.fromObject({
          source: "scheduled",
          targetUrl: "https://google.com", // 👈 replace with your app URL
          checks: ["page_loads", "has_title", "no_console_errors"],
        }),
        retryAttempts: 1,
      })
    );

    // ── CloudWatch Alarm: alert on test failures ─────────────────────────
    const errorAlarm = playwrightFn
      .metricErrors({ period: cdk.Duration.minutes(5) })
      .createAlarm(this, "TestFailureAlarm", {
        alarmName: "playwright-test-failures",
        alarmDescription: "Playwright synthetic tests are failing",
        threshold: 1,
        evaluationPeriods: 1,
        treatMissingData: cdk.aws_cloudwatch.TreatMissingData.NOT_BREACHING,
      });

    // ── Outputs ──────────────────────────────────────────────────────────
    this.apiUrl = new cdk.CfnOutput(this, "ApiUrl", {
      value: api.url,
      description: "Playwright test runner API URL",
      exportName: "PlaywrightApiUrl",
    });

    new cdk.CfnOutput(this, "AsyncApiUrl", {
      value: `${api.url}test-async`,
      description: "Async endpoint for long-running test suites",
    });

    new cdk.CfnOutput(this, "ArtifactsBucket", {
      value: artifactsBucket.bucketName,
      description: "S3 bucket storing screenshots and test reports",
    });

    new cdk.CfnOutput(this, "FunctionArn", {
      value: playwrightFn.functionArn,
      description: "Lambda function ARN for direct invocation",
    });

    new cdk.CfnOutput(this, "LogGroup", {
      value: logGroup.logGroupName,
      description: "CloudWatch log group for test output",
    });

    // Tag everything
    cdk.Tags.of(this).add("Project", "playwright-lambda");
    cdk.Tags.of(this).add("ManagedBy", "CDK");
  }
}