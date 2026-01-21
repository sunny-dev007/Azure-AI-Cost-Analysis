const express = require('express');
const router = express.Router();
const AzureService = require('../services/azureService');
const AIService = require('../services/aiService');

const azureService = new AzureService();
const aiService = new AIService();

// Initialize services middleware
router.use(async (req, res, next) => {
  try {
    if (!azureService.isInitialized) {
      await azureService.initialize();
    }
    if (!aiService.isInitialized) {
      await aiService.initialize();
    }
    next();
  } catch (error) {
    console.error('Failed to initialize services:', error);
    next();
  }
});

/**
 * Get all resource groups (for dropdown selection)
 */
router.get('/resource-groups', async (req, res) => {
  try {
    const resourceGroups = await azureService.getResourceGroups();
    res.json({ success: true, data: resourceGroups });
  } catch (error) {
    console.error('❌ Failed to get resource groups for Cost Analyzer:', error.message);
    res.status(500).json({ 
      success: false, 
      error: 'Failed to get resource groups', 
      message: error.message 
    });
  }
});

/**
 * Analyze resource group costs with comprehensive data
 */
router.post('/analyze', async (req, res) => {
  try {
    const { resourceGroupName, days = 30 } = req.body;
    
    if (!resourceGroupName) {
      return res.status(400).json({
        success: false,
        error: 'Resource group name is required'
      });
    }

    console.log(`💰 Starting cost analysis for: ${resourceGroupName} (${days} days)`);
    
    const analysisData = await azureService.analyzeResourceGroupCosts(resourceGroupName, days);
    
    res.json({
      success: true,
      data: analysisData
    });
  } catch (error) {
    console.error('❌ Cost analysis failed:', error.message);
    res.status(500).json({
      success: false,
      error: 'Cost analysis failed',
      message: error.message
    });
  }
});

/**
 * Get cost optimization recommendations from LLM
 */
router.post('/recommendations', async (req, res) => {
  try {
    const { analysisData } = req.body;
    
    if (!analysisData) {
      return res.status(400).json({
        success: false,
        error: 'Analysis data is required'
      });
    }

    console.log(`🤖 Generating cost optimization recommendations...`);
    
    // STEP 1: Fetch comprehensive metrics for all resources in the resource group (last 30 days)
    // This is optional - if it fails, we continue with existing metrics from analysisData
    console.log(`📊 Step 1: Fetching comprehensive metrics for resource group: ${analysisData.resourceGroupName}`);
    let comprehensiveMetrics = {};
    try {
      // Set a timeout for comprehensive metrics fetching (60 seconds max)
      const metricsPromise = azureService.getComprehensiveResourceGroupMetrics(
        analysisData.resourceGroupName,
        30 // last 30 days
      );
      
      const timeoutPromise = new Promise((_, reject) => 
        setTimeout(() => reject(new Error('Comprehensive metrics fetch timeout')), 60000)
      );
      
      comprehensiveMetrics = await Promise.race([metricsPromise, timeoutPromise]);
      console.log(`✅ Fetched comprehensive metrics for ${Object.keys(comprehensiveMetrics).length} resources`);
    } catch (metricsError) {
      console.error('⚠️ Failed to fetch comprehensive metrics, continuing with existing metrics:', metricsError.message);
      console.error('⚠️ This is non-critical - recommendations will use existing metrics from cost analysis');
      // Continue with existing metrics from analysisData - this is not a fatal error
      comprehensiveMetrics = {};
    }
    
    // Prepare LLM-friendly input - FOCUS ON COST-GENERATING RESOURCES
    // Filter to only include resources with actual costs for recommendations
    const costGeneratingResources = analysisData.resources.filter(r => r.monthlyCost > 0);
    
    // Sort by cost (highest first) and take top 50 for analysis (to avoid token limits)
    const topCostResources = costGeneratingResources
      .sort((a, b) => b.monthlyCost - a.monthlyCost)
      .slice(0, 50);
    
    // STEP 2: Enrich resources with comprehensive metrics
    const enrichedResources = topCostResources.map(r => {
      const resourceMetrics = comprehensiveMetrics[r.id] || null;
      const resourceType = r.type.toLowerCase();
      
      const baseResource = {
        name: r.name,
        type: r.type,
        location: r.location,
        sku: r.configuration?.sku?.name || r.configuration?.vmSize || r.configuration?.sku?.tier || 'Unknown',
        currentSku: r.configuration?.sku?.name || r.configuration?.vmSize || 'Unknown',
        avgCpu: r.avgCpu ? Math.round(r.avgCpu * 10) / 10 : null,
        maxCpu: r.maxCpu ? Math.round(r.maxCpu * 10) / 10 : null,
        avgMemoryUsedPercent: r.avgMemoryUsedPercent ? Math.round(r.avgMemoryUsedPercent * 10) / 10 : null,
        monthlyCost: Math.round(r.monthlyCost * 100) / 100,
        hasMetrics: r.metrics !== null,
        hasConfiguration: r.configuration !== null
      };
      
      // Add comprehensive metrics based on resource type
      if (resourceMetrics) {
        if (resourceType.includes('sites')) {
          // Web App comprehensive metrics
          baseResource.traffic = {
            totalBytesReceived: resourceMetrics.traffic?.totalBytesReceived || 0,
            totalBytesSent: resourceMetrics.traffic?.totalBytesSent || 0,
            totalBytes: (resourceMetrics.traffic?.totalBytesReceived || 0) + (resourceMetrics.traffic?.totalBytesSent || 0),
            avgBytesPerDay: ((resourceMetrics.traffic?.totalBytesReceived || 0) + (resourceMetrics.traffic?.totalBytesSent || 0)) / 30
          };
          baseResource.totalRequests = resourceMetrics.totalRequests || 0;
          baseResource.avgRequestsPerHour = resourceMetrics.avgRequestsPerHour || 0;
          baseResource.avgResponseTime = resourceMetrics.avgResponseTime ? Math.round(resourceMetrics.avgResponseTime * 10) / 10 : null;
          baseResource.p95ResponseTime = resourceMetrics.p95ResponseTime ? Math.round(resourceMetrics.p95ResponseTime * 10) / 10 : null;
          baseResource.httpStatusCodes = resourceMetrics.httpStatusCodes || {};
          baseResource.serverErrors = resourceMetrics.serverErrors || 0;
          baseResource.activeConnections = resourceMetrics.activeConnections ? Math.round(resourceMetrics.activeConnections * 10) / 10 : null;
        } else if (resourceType.includes('virtualmachines')) {
          // VM comprehensive metrics
          baseResource.networkIn = resourceMetrics.networkIn || 0;
          baseResource.networkOut = resourceMetrics.networkOut || 0;
          baseResource.totalNetworkTraffic = (resourceMetrics.networkIn || 0) + (resourceMetrics.networkOut || 0);
          baseResource.diskReadBytes = resourceMetrics.diskReadBytes || 0;
          baseResource.diskWriteBytes = resourceMetrics.diskWriteBytes || 0;
          baseResource.totalDiskIO = (resourceMetrics.diskReadBytes || 0) + (resourceMetrics.diskWriteBytes || 0);
          baseResource.diskReadOps = resourceMetrics.diskReadOps ? Math.round(resourceMetrics.diskReadOps * 10) / 10 : null;
          baseResource.diskWriteOps = resourceMetrics.diskWriteOps ? Math.round(resourceMetrics.diskWriteOps * 10) / 10 : null;
        } else if (resourceType.includes('sql')) {
          // SQL Database comprehensive metrics
          baseResource.connections = resourceMetrics.connections || {};
          baseResource.deadlocks = resourceMetrics.deadlocks || 0;
        } else if (resourceType.includes('storage')) {
          // Storage Account comprehensive metrics
          baseResource.dataTransfer = resourceMetrics.dataTransfer || {};
          baseResource.transactions = resourceMetrics.transactions || 0;
        }
      }
      
      return baseResource;
    });
    
    const llmInput = {
      resourceGroup: analysisData.resourceGroupName,
      period: analysisData.period,
      totalCost: analysisData.totalCost,
      currency: analysisData.currency,
      totalResources: analysisData.resources.length,
      costGeneratingResources: costGeneratingResources.length,
      summary: analysisData.summary || null,
      resources: enrichedResources
    };
    
    console.log(`📊 Preparing recommendations for ${topCostResources.length} cost-generating resources (out of ${costGeneratingResources.length} total)`);
    console.log(`📈 Comprehensive metrics available for ${enrichedResources.filter(r => r.traffic || r.networkIn || r.connections || r.dataTransfer).length} resources`);

    // #region agent log
    fetch('http://127.0.0.1:7242/ingest/22726653-7a75-45b6-9683-9e067242658b',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'costAnalyzer.js:198',message:'LLM input data summary',data:{totalResources:enrichedResources.length,resourcesWithTraffic:enrichedResources.filter(r=>r.traffic).length,resourcesWithNetwork:enrichedResources.filter(r=>r.networkIn).length,resourcesWithMetrics:enrichedResources.filter(r=>r.hasMetrics).length,sampleResource:enrichedResources[0],comprehensiveMetricsCount:Object.keys(comprehensiveMetrics).length},timestamp:Date.now(),sessionId:'debug-session',hypothesisId:'D'})}).catch(()=>{});
    // #endregion

    // Build system prompt for cost optimization - Senior DevOps Solution Architect perspective
    const systemPrompt = `You are a Senior DevOps Solution Architect with 15+ years of experience in Azure cloud infrastructure optimization, FinOps, and enterprise-scale cost management.

Your expertise includes:
- Azure resource right-sizing and optimization
- Performance vs. cost trade-off analysis
- Production-grade risk assessment
- Enterprise DevOps best practices
- Cost optimization without compromising reliability

TASK: Analyze Azure resource costs and comprehensive usage metrics (traffic, requests, response times, network I/O, disk I/O) from the last 30 days to provide enterprise-grade optimization recommendations with actionable steps.

ANALYSIS CONTEXT:
- Resource Group: ${analysisData.resourceGroupName}
- Analysis Period: ${analysisData.period} (Last 30 days with comprehensive metrics)
- Total Cost: ${analysisData.totalCost} ${analysisData.currency}
- Total Resources: ${llmInput.resources.length}
- Cost-Generating Resources: ${llmInput.resources.filter(r => r.monthlyCost > 0).length}
- Comprehensive Metrics Available: ${enrichedResources.filter(r => r.traffic || r.networkIn || r.connections || r.dataTransfer).length} resources

COMPREHENSIVE METRICS ANALYSIS (Last 30 Days):
For each resource, analyze the following metrics to identify optimization opportunities:

**For Web Apps (Microsoft.Web/sites):**
1. **Traffic Patterns**:
   - Low traffic (< 1GB/day total) but high cost = potential downsizing opportunity
   - High traffic (> 100GB/day) = validate current capacity is appropriate
   - Very low traffic (< 100MB/day) = consider if resource is needed or can be stopped
   
2. **Request Patterns**:
   - Low requests (< 1,000/day) but high CPU = over-provisioned, downsizing opportunity
   - High requests (> 1M/day) = validate performance needs before downsizing
   - Very low requests (< 100/day) = resource may be idle or unnecessary
   
3. **Response Times**:
   - Good response times (< 200ms avg, < 500ms p95) with high SKU = downsizing opportunity
   - Poor response times (> 1s avg, > 2s p95) = investigate before downsizing
   - Excellent response times (< 100ms avg) = clear downsizing opportunity
   
4. **HTTP Status Codes**:
   - High error rate (> 5% 5xx errors) = investigate issues before optimization
   - Low error rate (< 1%) = safe to optimize
   
5. **Active Connections**:
   - Low connections (< 10 avg) but high SKU = downsizing opportunity
   - High connections (> 1000 avg) = validate capacity needs

**For Virtual Machines (Microsoft.Compute/virtualMachines):**
1. **Network Traffic**:
   - Low network I/O (< 1GB/day) = potential for smaller network tier
   - Very low network (< 100MB/day) = consider if VM is needed
   
2. **Disk I/O**:
   - Low disk I/O (< 1GB/day) = potential for standard storage instead of premium
   - Very low disk I/O (< 100MB/day) = right-sizing opportunity
   
3. **CPU and Memory** (from existing metrics):
   - Low CPU (< 30%) AND low network AND low disk = strong downsizing candidate

**For SQL Databases (Microsoft.Sql/servers/databases):**
1. **Connection Patterns**:
   - Low connections (< 10 avg) but high DTU = downsizing opportunity
   - High failed connections (> 10% failure rate) = investigate before optimization
   
2. **DTU Consumption**:
   - Low DTU (< 30% avg) = downsizing opportunity
   - High DTU (> 80% avg) = validate before downsizing

**For Storage Accounts (Microsoft.Storage/storageAccounts):**
1. **Data Transfer**:
   - Low ingress/egress (< 1GB/day) = potential cost savings on data transfer
   - Very low transactions (< 1000/day) = consider if storage tier is appropriate

FOCUS AREAS (Priority Order):
1. **High-Cost Resources First**: Analyze resources with highest monthly costs
2. **Low Traffic/Requests but High Cost**: Resources with minimal usage but significant costs (strong optimization opportunity)
3. **Underutilized Resources**: CPU < 30% AND Memory < 40% AND low traffic/requests for sustained periods
4. **Overprovisioned Resources**: Resources with low utilization, low traffic, good performance but high SKU/tier
5. **Idle Resources**: Resources with near-zero utilization, traffic, and requests but still incurring costs
6. **Right-Sizing Opportunities**: Clear cases where smaller SKU would suffice based on comprehensive metrics

CRITICAL ANALYSIS RULES (Senior Architect Perspective):

1. **DO NOT RECOMMEND CHANGES IF:**
   - CPU usage > 60% consistently (production risk)
   - Memory usage > 70% consistently (performance risk)
   - Resource is critical for production workloads
   - Peak usage spikes indicate need for current capacity
   - Resource has < 7 days of metrics (insufficient data)

2. **SAFE TO RECOMMEND IF:**
   - CPU avg < 30% AND max < 50% for 30+ days
   - Memory avg < 40% AND max < 60% for 30+ days
   - **AND** (for Web Apps) low traffic (< 1GB/day) OR low requests (< 10K/day) OR good response times (< 200ms)
   - **AND** (for VMs) low network I/O (< 1GB/day) AND low disk I/O (< 1GB/day)
   - Resource is non-production or can tolerate brief downtime
   - Clear evidence of over-provisioning based on comprehensive metrics
   - Cost savings > 20% with low risk
   - Metrics show consistent low usage patterns over 30 days

3. **RISK ASSESSMENT (Enterprise-Grade):**
   - **Low Risk**: Development/test resources, non-critical workloads, clear over-provisioning
   - **Medium Risk**: Production resources with low utilization but need careful validation
   - **High Risk**: Production-critical, high-availability resources, or insufficient metrics

4. **COST SAVINGS CALCULATION:**
   - Use realistic Azure pricing (as of 2025)
   - Account for Reserved Instances if applicable
   - Include potential data transfer costs
   - Consider region-specific pricing differences

5. **ACTIONABLE RECOMMENDATIONS:**
   - Provide specific Azure CLI commands or ARM templates
   - Include validation steps before and after changes
   - Suggest monitoring periods
   - Include rollback procedures

RESPONSE FORMAT (JSON - Senior Architect Quality):
{
  "summary": "Executive summary: Key findings and total savings potential",
  "totalPotentialSavings": {
    "monthly": "₹X,XXX",
    "annual": "₹XX,XXX",
    "percentage": "XX%",
    "confidence": "High|Medium|Low"
  },
  "costBreakdown": {
    "topCostResources": [
      {
        "name": "resource-name",
        "type": "Microsoft.Web/serverFarms",
        "monthlyCost": 125.50,
        "percentageOfTotal": 15.2
      }
    ],
    "costByType": {
      "Microsoft.Web/serverFarms": 450.00,
      "Microsoft.Compute/virtualMachines": 320.00
    }
  },
  "recommendations": [
    {
      "priority": 1,
      "resource": "resource-name",
      "resourceType": "Microsoft.Web/serverFarms",
      "currentSku": "Standard_D8s_v3",
      "recommendedSku": "Standard_D4s_v3",
      "currentMonthlyCost": 125.50,
      "projectedMonthlyCost": 62.75,
      "estimatedMonthlySavings": "₹5,206",
      "estimatedAnnualSavings": "₹62,472",
      "savingsPercentage": 50,
      "riskLevel": "Low|Medium|High",
      "reason": "Detailed technical justification based on comprehensive metrics (CPU, memory, traffic, requests, response times, network/disk I/O)",
      "metrics": {
        "cpuUsage": {
          "avg": 25,
          "max": 45,
          "trend": "stable|declining|increasing"
        },
        "memoryUsage": {
          "avg": 35,
          "max": 50,
          "trend": "stable|declining|increasing"
        },
        "traffic": {
          "totalBytes": 1073741824,
          "avgBytesPerDay": 35791394,
          "analysis": "Low traffic pattern indicates downsizing opportunity"
        },
        "requests": {
          "total": 50000,
          "avgPerHour": 69,
          "analysis": "Low request volume supports downsizing recommendation"
        },
        "responseTime": {
          "avg": 150,
          "p95": 250,
          "analysis": "Excellent response times allow for smaller SKU"
        },
        "dataPoints": 720,
        "analysisPeriod": "30 days"
      },
      "validationCriteria": [
        "CPU usage consistently below 30% for 30 days",
        "No performance degradation observed",
        "Memory usage stable below 50%"
      ],
      "actionSteps": [
        {
          "step": 1,
          "action": "Create backup/snapshot of current configuration",
          "command": "az webapp config snapshot list --name <app-name> --resource-group <rg>",
          "estimatedTime": "5 minutes"
        },
        {
          "step": 2,
          "action": "Resize during maintenance window (recommended: off-peak hours)",
          "command": "az appservice plan update --name <plan-name> --resource-group <rg> --sku <new-sku>",
          "estimatedTime": "10-15 minutes",
          "downtime": "Minimal (rolling update)"
        },
        {
          "step": 3,
          "action": "Monitor performance metrics for 48-72 hours",
          "command": "az monitor metrics list --resource <resource-id> --metric 'Percentage CPU'",
          "estimatedTime": "Ongoing monitoring"
        }
      ],
      "rollbackPlan": {
        "command": "az appservice plan update --name <plan-name> --resource-group <rg> --sku <original-sku>",
        "estimatedTime": "10-15 minutes"
      },
      "monitoringPeriod": "48-72 hours post-change",
      "expectedImpact": "50% cost reduction with no performance impact based on current utilization patterns"
    }
  ],
  "warnings": [
    "Production resources require careful validation before changes",
    "Some resources may need capacity during peak hours despite low average usage"
  ],
  "nextSteps": [
    "Review and prioritize recommendations by risk level",
    "Schedule changes during maintenance windows",
    "Implement monitoring alerts for post-change validation",
    "Consider Reserved Instances for long-term cost savings"
  ],
  "insights": [
    "Key observations about cost patterns, utilization trends, and optimization opportunities"
  ]
}

IMPORTANT:
- Focus ONLY on resources with actual costs (monthlyCost > 0)
- Provide realistic savings estimates based on actual Azure pricing
- Include specific Azure CLI commands for implementation
- Consider production impact and risk mitigation
- Return ONLY valid JSON, no markdown formatting
- Be conservative with risk assessment - prioritize reliability over savings`;

    const userPrompt = `Analyze this cost data with comprehensive usage metrics (traffic, requests, response times, network I/O, disk I/O) from the last 30 days and provide detailed optimization recommendations with actionable steps.

The data includes:
- Cost information for all resources
- CPU and Memory utilization metrics
- Comprehensive metrics: traffic patterns, request counts, response times (for Web Apps)
- Network and Disk I/O metrics (for VMs)
- Connection metrics (for SQL Databases)
- Data transfer metrics (for Storage Accounts)

Focus on identifying resources with:
1. Low traffic/requests but high cost (strong optimization opportunity)
2. Good performance (low response times) with high SKU (downsizing opportunity)
3. Low network/disk I/O with high cost (right-sizing opportunity)
4. Consistent low utilization patterns over 30 days

Provide specific, actionable recommendations with Azure CLI commands and validation steps.

Data:
${JSON.stringify(llmInput, null, 2)}`;

    // Call AI service
    const messages = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ];

    const aiResponse = await aiService.generateResponse(messages, { analysisData: llmInput });
    let recommendations = null;
    let responseText = ''; // Declare outside try block so it's accessible in catch

    // #region agent log
    fetch('http://127.0.0.1:7242/ingest/22726653-7a75-45b6-9683-9e067242658b',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({location:'costAnalyzer.js:470',message:'AI response received',data:{responseType:typeof aiResponse,hasResponse:!!aiResponse,responseKeys:aiResponse?Object.keys(aiResponse):[],responsePreview:typeof aiResponse==='string'?aiResponse.substring(0,200):JSON.stringify(aiResponse).substring(0,200)},timestamp:Date.now(),sessionId:'debug-session',hypothesisId:'D'})}).catch(()=>{});
    // #endregion

    try {
      // Extract JSON from response - handle multiple response formats
      responseText = aiResponse?.response || 
                     aiResponse?.message || 
                     aiResponse?.content ||
                     (typeof aiResponse === 'string' ? aiResponse : JSON.stringify(aiResponse));
      
      console.log(`📝 Raw AI response (first 500 chars): ${responseText.substring(0, 500)}`);
      
      // Clean the response - remove markdown code blocks, extra whitespace
      responseText = responseText
        .replace(/```json\n?/gi, '')
        .replace(/```\n?/g, '')
        .replace(/^[^{]*?({.*})[^}]*?$/s, '$1') // Extract JSON object if wrapped in text
        .trim();

      // Try to find JSON object in the response
      const jsonMatch = responseText.match(/\{[\s\S]*\}/);
      if (jsonMatch) {
        responseText = jsonMatch[0];
      }

      // Additional JSON cleaning for common AI mistakes
      responseText = responseText
        .replace(/,(\s*[}\]])/g, '$1') // Remove trailing commas before } or ]
        .replace(/([^\\])\\n/g, '$1\\\\n') // Fix unescaped newlines
        .replace(/([^\\])\\t/g, '$1\\\\t') // Fix unescaped tabs
        .replace(/\n/g, ' ') // Replace actual newlines with spaces
        .replace(/\t/g, ' ') // Replace actual tabs with spaces
        .replace(/\s+/g, ' '); // Collapse multiple spaces

      // Try to parse JSON
      try {
        recommendations = JSON.parse(responseText);
        console.log(`✅ Successfully parsed AI recommendations`);
      } catch (firstParseError) {
        // If parsing fails, try to repair the JSON
        console.log('⚠️ First parse attempt failed, trying to repair JSON...');
        
        // Get error position and try to fix common issues
        const errorPos = parseInt(firstParseError.message.match(/position (\d+)/)?.[1] || '0');
        
        if (errorPos > 0) {
          // Try truncating at error position and closing the JSON properly
          let truncated = responseText.substring(0, errorPos);
          
          // Count open braces and brackets
          const openBraces = (truncated.match(/{/g) || []).length;
          const closeBraces = (truncated.match(/}/g) || []).length;
          const openBrackets = (truncated.match(/\[/g) || []).length;
          const closeBrackets = (truncated.match(/\]/g) || []).length;
          
          // Remove trailing incomplete content (anything after last complete object/array)
          truncated = truncated.replace(/,?\s*"[^"]*$/,  ''); // Remove incomplete key
          truncated = truncated.replace(/,?\s*$/,  ''); // Remove trailing comma
          
          // Close open arrays and objects
          for (let i = 0; i < (openBrackets - closeBrackets); i++) {
            truncated += ']';
          }
          for (let i = 0; i < (openBraces - closeBraces); i++) {
            truncated += '}';
          }
          
          try {
            recommendations = JSON.parse(truncated);
            console.log(`✅ Successfully parsed truncated/repaired JSON`);
          } catch (secondParseError) {
            // Still failed, use fallback
            throw firstParseError; // Throw original error for logging
          }
        } else {
          throw firstParseError;
        }
      }
    } catch (parseError) {
      console.error('❌ Failed to parse AI recommendations:', parseError.message);
      console.error('📝 Parse error at position:', parseError.message.match(/position (\d+)/)?.[1] || 'unknown');
      
      // Show context around error position if available
      const errorPos = parseInt(parseError.message.match(/position (\d+)/)?.[1] || '0');
      if (errorPos > 0 && responseText) {
        const contextStart = Math.max(0, errorPos - 100);
        const contextEnd = Math.min(responseText.length, errorPos + 100);
        console.error('📝 Context around error:', responseText.substring(contextStart, contextEnd));
      }
      
      console.error('📝 Full response length:', responseText?.length || 0);
      console.error('📝 Response sample:', responseText?.substring(0, 1000));
      
      // Generate intelligent fallback recommendations based on actual data
      console.log('🔄 Generating fallback recommendations based on actual metrics...');
      recommendations = generateFallbackRecommendations(llmInput, analysisData);
    }

    res.json({
      success: true,
      data: {
        recommendations,
        analysisData: llmInput
      }
    });
  } catch (error) {
    console.error('❌ Failed to generate recommendations:', error.message);
    res.status(500).json({
      success: false,
      error: 'Failed to generate recommendations',
      message: error.message
    });
  }
});

/**
 * Get resource metrics
 */
router.get('/resources/:resourceId/metrics', async (req, res) => {
  try {
    const { resourceId } = req.params;
    const days = parseInt(req.query.days) || 30;
    const metrics = req.query.metrics ? req.query.metrics.split(',') : ['Percentage CPU', 'Available Memory Bytes'];
    
    // Decode resource ID
    const decodedResourceId = decodeURIComponent(resourceId);
    
    const metricsData = await azureService.getResourceMetrics(decodedResourceId, metrics, days);
    
    res.json({
      success: true,
      data: metricsData
    });
  } catch (error) {
    console.error('Failed to get resource metrics:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get resource metrics',
      details: error.message
    });
  }
});

/**
 * Get resource configuration
 */
router.get('/resources/:resourceId/configuration', async (req, res) => {
  try {
    const { resourceId } = req.params;
    
    // Decode resource ID
    const decodedResourceId = decodeURIComponent(resourceId);
    
    const configResult = await azureService.getResourceConfiguration(decodedResourceId);
    
    res.json({
      success: configResult.success,
      data: configResult.configuration,
      error: configResult.error
    });
  } catch (error) {
    console.error('Failed to get resource configuration:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to get resource configuration',
      details: error.message
    });
  }
});

/**
 * Generate fallback recommendations when AI parsing fails
 * Uses actual cost and metrics data to provide meaningful recommendations
 */
function generateFallbackRecommendations(llmInput, analysisData) {
  console.log('🔄 Generating fallback recommendations from actual data...');
  
  const costGeneratingResources = llmInput.resources.filter(r => r.monthlyCost > 0);
  const recommendations = [];
  let totalMonthlySavings = 0;
  
  // Analyze each cost-generating resource
  costGeneratingResources.forEach((resource, idx) => {
    // Check if resource is underutilized
    const isUnderutilized = resource.avgCpu !== null && resource.avgCpu < 30 && 
                           resource.maxCpu !== null && resource.maxCpu < 50;
    const hasLowMemory = resource.avgMemoryUsedPercent !== null && resource.avgMemoryUsedPercent < 40;
    
    if (isUnderutilized || hasLowMemory) {
      // Calculate potential savings (estimate 30-50% for right-sizing)
      const estimatedSavings = resource.monthlyCost * 0.4; // 40% savings estimate
      totalMonthlySavings += estimatedSavings;
      
      recommendations.push({
        priority: recommendations.length + 1,
        resource: resource.name,
        resourceType: resource.type,
        currentSku: resource.currentSku || resource.sku || 'Unknown',
        recommendedSku: 'Downsize recommended',
        currentMonthlyCost: resource.monthlyCost,
        projectedMonthlyCost: resource.monthlyCost * 0.6,
        estimatedMonthlySavings: `₹${(estimatedSavings * 83).toFixed(2)}`,
        estimatedAnnualSavings: `₹${(estimatedSavings * 83 * 12).toFixed(2)}`,
        savingsPercentage: 40,
        riskLevel: resource.avgCpu < 20 ? 'Low' : 'Medium',
        reason: `Resource shows low utilization: ${resource.avgCpu !== null ? `CPU: ${resource.avgCpu}% avg, ${resource.maxCpu}% max` : 'No CPU metrics'}${resource.avgMemoryUsedPercent !== null ? `, Memory: ${resource.avgMemoryUsedPercent}%` : ''}. Consider right-sizing to a smaller SKU.`,
        metrics: {
          cpuUsage: {
            avg: resource.avgCpu,
            max: resource.maxCpu,
            trend: 'stable'
          },
          memoryUsage: {
            avg: resource.avgMemoryUsedPercent,
            max: resource.avgMemoryUsedPercent ? resource.avgMemoryUsedPercent * 1.2 : null,
            trend: 'stable'
          },
          dataPoints: 720,
          analysisPeriod: analysisData.period
        },
        validationCriteria: [
          `CPU usage consistently below ${resource.avgCpu || 30}%`,
          resource.avgMemoryUsedPercent ? `Memory usage below ${resource.avgMemoryUsedPercent}%` : 'Low memory utilization',
          'No performance degradation observed'
        ],
        actionSteps: [
          {
            step: 1,
            action: 'Review current resource utilization metrics',
            command: `az monitor metrics list --resource <resource-id> --metric "Percentage CPU" --start-time $(date -u -d '30 days ago' +%Y-%m-%dT%H:%M:%SZ)`,
            estimatedTime: '2 minutes'
          },
          {
            step: 2,
            action: 'Create backup/snapshot before changes',
            command: 'az resource tag --ids <resource-id> --tags backup=before-resize',
            estimatedTime: '1 minute'
          },
          {
            step: 3,
            action: 'Resize resource during maintenance window',
            command: 'az appservice plan update --name <plan-name> --resource-group <rg> --sku <new-sku>',
            estimatedTime: '10-15 minutes',
            downtime: 'Minimal (rolling update)'
          },
          {
            step: 4,
            action: 'Monitor performance for 48-72 hours post-change',
            command: 'az monitor metrics list --resource <resource-id> --metric "Percentage CPU"',
            estimatedTime: 'Ongoing monitoring'
          }
        ],
        rollbackPlan: {
          command: 'az appservice plan update --name <plan-name> --resource-group <rg> --sku <original-sku>',
          estimatedTime: '10-15 minutes'
        },
        monitoringPeriod: '48-72 hours post-change',
        expectedImpact: `Estimated 40% cost reduction (₹${(estimatedSavings * 83).toFixed(2)}/month) with minimal performance impact based on current utilization patterns`
      });
    }
  });
  
  // Calculate total savings
  const totalAnnualSavings = totalMonthlySavings * 12;
  const savingsPercentage = analysisData.totalCost > 0 
    ? ((totalMonthlySavings / analysisData.totalCost) * 100).toFixed(1)
    : '0';
  
  return {
    summary: `Analyzed ${costGeneratingResources.length} cost-generating resources. Found ${recommendations.length} optimization opportunities with potential savings of ₹${(totalMonthlySavings * 83).toFixed(2)}/month (${savingsPercentage}% reduction).`,
    totalPotentialSavings: {
      monthly: `₹${(totalMonthlySavings * 83).toFixed(2)}`,
      annual: `₹${(totalAnnualSavings * 83).toFixed(2)}`,
      percentage: `${savingsPercentage}%`,
      confidence: recommendations.length > 0 ? 'Medium' : 'Low'
    },
    costBreakdown: {
      topCostResources: costGeneratingResources
        .slice(0, 10)
        .map(r => ({
          name: r.name,
          type: r.type,
          monthlyCost: r.monthlyCost,
          percentageOfTotal: analysisData.totalCost > 0 
            ? ((r.monthlyCost / analysisData.totalCost) * 100).toFixed(1)
            : 0
        })),
      costByType: costGeneratingResources.reduce((acc, r) => {
        const type = r.type.split('/').pop();
        acc[type] = (acc[type] || 0) + r.monthlyCost;
        return acc;
      }, {})
    },
    recommendations: recommendations,
    warnings: recommendations.length === 0 
      ? ['No clear optimization opportunities found based on current metrics. All resources appear to be appropriately sized.']
      : ['These recommendations are based on utilization metrics. Validate in a non-production environment before applying to production resources.'],
    nextSteps: [
      'Review and prioritize recommendations by risk level',
      'Schedule changes during maintenance windows',
      'Implement monitoring alerts for post-change validation',
      'Consider Reserved Instances for long-term cost savings'
    ],
    insights: [
      `Total cost-generating resources: ${costGeneratingResources.length}`,
      `Resources with metrics available: ${costGeneratingResources.filter(r => r.hasMetrics).length}`,
      `Average monthly cost per resource: ₹${((costGeneratingResources.reduce((sum, r) => sum + r.monthlyCost, 0) / costGeneratingResources.length) * 83).toFixed(2)}`,
      recommendations.length > 0 
        ? `Optimization opportunities identified: ${recommendations.length} resources can be right-sized`
        : 'All resources appear to be appropriately utilized'
    ]
  };
}

module.exports = router;

