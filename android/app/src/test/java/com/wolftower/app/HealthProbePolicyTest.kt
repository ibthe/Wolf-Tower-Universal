package com.wolftower.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class HealthProbePolicyTest {
    @Test fun oneReachableHostDoesNotMaskPartialServiceFailure() {
        assertFalse(HealthProbePolicy.isHealthy(1, 4))
        assertFalse(HealthProbePolicy.isHealthy(2, 5))
    }

    @Test fun majorityOfEndpointsIsRequired() {
        assertTrue(HealthProbePolicy.isHealthy(3, 4))
        assertTrue(HealthProbePolicy.isHealthy(3, 5))
        assertFalse(HealthProbePolicy.isHealthy(2, 4))
    }

    @Test fun smallAndEmptyProbeSetsAreHandledExplicitly() {
        assertEquals(1, HealthProbePolicy.requiredSuccesses(1))
        assertEquals(2, HealthProbePolicy.requiredSuccesses(2))
        assertEquals(0, HealthProbePolicy.requiredSuccesses(0))
        assertFalse(HealthProbePolicy.isHealthy(0, 0))
    }
}
